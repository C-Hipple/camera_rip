# Camera Photo Import & Selector

A web-based application for importing photos from your camera's SD card, reviewing them, selecting the best shots, and exporting both JPEGs and raw files (CR3, ORF). Built with a Go backend and React frontend.

## Features

- **Import from SD Card**: Automatically detects and imports JPEG photos from Canon (DCIM/100CANON) and Olympus/OM System (DCIM/100OLYMP, DCIM/100OMSYS) cameras
- **Photo Review**: Navigate through imported photos with keyboard shortcuts
- **Smart Selection**: Mark photos for export with visual feedback
- **Pin & Compare**: Pin one photo to compare side-by-side with others
- **Find Blurry Photos**: Scan a session for shots with nothing in focus and mark them for deletion, ready to review before anything is deleted
- **Scenes**: Photos shot moments apart, like the frames of a burst, are bracketed together under the film strip; select the best one and one keypress marks the rest of the scene for deletion
- **Non-Destructive Editing**: Flip, crop and adjust white balance, exposure, black level, highlights, shadows and a graduated sky pull, over the whole photo or through masks you draw on part of it (brighten the bird, leave the background as shot); the untouched original is kept in an `unedited/` folder and can be restored or compared side-by-side at any time
- **Open Any Folder**: Point the same review, selection and editing tools at a folder anywhere on your computer, with no import involved
- **Batch Export**: Move selected JPEGs to an export folder, leaving symlinks behind so nothing is stored twice
- **Raw File Export**: Copy corresponding raw files (Canon CR3, Olympus ORF) directly from SD card for selected photos
- **Export Status Tracking**: Track how many raw files have been exported vs. how many are missing
- **Upload to a Gallery**: Post a selected photo straight to a photo gallery with a title, hashtags and an album
- **Agent Editing (MCP)**: Let a local AI agent (Claude Code, Claude Desktop, Cursor, …) look at a photo, measure its clipping and dial in the same edits the editor offers — e.g. "bring the sky back on 100_IMG_0042.JPG without darkening the bird"

## Screenshot

![Camera Rip Screenshot](doc/screenshot.png)

## Prerequisites

Before you begin, ensure you have the following installed:
- **Go 1.22+** (older versions should work too)
- **Node.js and npm** (for building the frontend)

**Or**, if you have Nix installed, you can skip the manual setup entirely and use:

```bash
nix-build
./result/bin/backend
```

This will build the entire project (frontend + backend) and create a single self-contained binary.

## Installation & Setup

### 1. Clone the Repository

```bash
git clone <repository-url>
cd camera_rip
```

### 2. Install Dependencies

```bash
make install
```

This will install both frontend (npm) and backend (Go) dependencies.

### 3. Build and Run

```bash
make build-and-run
```

This will build the frontend, copy it to the backend, compile the Go binary, and start the server.

Alternatively, you can build and run separately:

```bash
make build    # Build everything
make run      # Run the application
```

The application will be available at `http://localhost:5001`

### 4. Optional: Connect a Photo Gallery

To enable the **Upload to Gallery** button, set two environment variables before
starting the server:

| Variable | Example | What it is |
| --- | --- | --- |
| `GALLERY_BASE_URL` | `https://gallery.example.com` | The gallery's root URL. Uploads go to `<base>/api/upload`, and the album list is read from `<base>/api/albums`. |
| `GALLERY_PASSWORD` | `hunter2` | The same password you sign in to the gallery with. |

```bash
GALLERY_BASE_URL=https://gallery.example.com GALLERY_PASSWORD=hunter2 make run
```

The password stays on the server: the browser asks the Go backend to perform the
upload, so the gallery password is never sent to the page. Use an `https://` base
URL — the gallery API carries the password in the request body, and the server
logs a warning at startup if the URL is plain HTTP.

If either variable is unset the feature stays switched off and the button is
hidden.

### Quick Development Run

For quick testing without building a binary, you can also run:

```bash
make frontend  # Build frontend only
cd backend-go && go run main.go
```

### How It Works

The frontend is embedded directly into the Go binary using Go's `embed` package. When you run `make build`, the React app is compiled to static files (HTML, CSS, JS), then the `//go:embed` directive in `main.go` reads these files at compile time and includes them as bytes inside the compiled binary. This creates a single, self-contained executable that serves the full web application from memory - no external files needed!

## Workflow

### 1. Import JPEGs from SD Card

1. Connect your camera's SD card to your computer
2. Click the **Import** button in the bottom-left corner
3. Optionally, set a "Since" date to only import photos after a certain date
4. JPEGs will be copied to `~/Pictures/photos/[timestamp]/`

### 2. Review and Select Photos

1. Use the directory dropdown to select an import session; type in it to filter the folders by name
2. Navigate through photos using:
   - **Arrow keys** (← →) or **j/k** keys
   - Thumbnail carousel (click to jump to a photo)
3. Select photos you want to keep:
   - Press **`s`** to select the current photo
   - Press **`x`** to unselect
4. The control bar under the film strip is split in two: the top row acts on
   the photo on screen (navigate, select, mark for deletion, edit, compare,
   upload, change view) and the row below the divider acts on the whole
   session (save, export raw, find blurry, delete from disk). Every shortcut
   is printed on the button that uses it
5. Use the **pin feature** to compare photos:
   - Press **`h`** to pin the current photo
   - Navigate to other photos to compare side-by-side
   - Press **`h`** again or **`Esc`** to unpin
6. Click **Save N Selections** on the session row when done
7. Selected JPEGs are moved to `~/Pictures/photos/[timestamp]/selected/`, with a
   symlink left in the session folder. The file in `selected/` is the only copy,
   so deleting it by hand deletes the photo

#### Keep the best of each burst

Photos taken moments apart, such as the frames of one burst fired in continuous
mode, are grouped into a **scene**. You still scroll through them one at a time,
but the thumbnails of a scene stand on one shared bar under the film strip, in
colours that alternate from one scene to the next, and the photo on screen says
where it falls (e.g. *3 of 5 in this scene*). A bar that runs off the edge of the
strip means the scene carries on out of sight. In the Thumbnail View each photo
of a scene carries a `3/5` badge instead.

Select the keeper, then press **`o`** (or click **Mark N Others from Scene for
Deletion**) to mark every other photo in its scene for deletion. Photos you have
selected or saved are left alone, so keeping two frames of a burst is just a
matter of selecting both first. Press **`o`** again to take the marks back off.
As with any mark, nothing is deleted until you press **Delete N from Disk**.

For now scenes are decided by timing alone, from the capture time in each
photo's EXIF: consecutive photos taken no more than two seconds apart belong
together. That joins the bursts you fire at one subject, and a group photo shot
one frame at a time, while walking on to something new takes longer. A photo
with no capture time in its EXIF is never grouped.

#### Clear out the missed shots

Click **Find Blurry** on the session row to check the focus of every photo you
have not already selected, saved or marked. Photos with nothing sharp anywhere
in the frame are marked for deletion, just as if you had pressed **`d`** on
each, and the carousel switches to **Marked for Deletion** so you can review
them. Nothing is deleted yet: press **`d`** on any photo worth keeping, then
click **Delete N from Disk** and confirm. The check judges the sharpest part of
the frame, so a small sharp bird against a deliberately blurred background
counts as in focus, and it errs on the side of keeping a doubtful photo. You
can carry on reviewing while it runs, and anything you select in the meantime
is never marked.

### 3. Edit a Photo

1. With a photo on screen, press **`e`** (or click **Edit**) to open the editor
2. Drag on the preview to draw a crop, drag inside the box to move it, or drag a
   corner to resize. A single click outside the box clears it back to the full frame
3. Tick **Lock ratio** to hold the crop at a fixed shape — Original, 1:1, 5:4, 4:3,
   3:2 or 16:9. Locking reshapes the box on screen right away and every later drag
   keeps that shape; presets follow the photo, so 3:2 stays upright on a portrait
   shot. The lock stays on as you move through the shoot, so cropping a whole
   session to one shape only needs ticking once
4. Drag the **Exposure** (±2 EV) and **Black level** (±100) sliders — the preview
   applies the same maths the saved file will, so what you see is what you get
5. Click **Flip horizontally** to mirror the photo, so a bird facing left faces
   right. The crop and any masks flip with it; click again to flip back
6. Click **Apply Edit**

#### Masks: adjusting part of the photo

The tabs above the sliders say what they adjust: **Whole photo**, or a mask.

1. Click **+ Add mask**, then drag on the photo to draw an ellipse round the bird
   (or pick **Rectangle**). The red overlay shows what the mask covers; the solid
   outline is its outer edge and the dashed line inside is where it reaches full
   strength, set by **Feather**
2. Add more shapes to grow it, or switch to **Subtract** (or hold Alt) to cut one
   out; Shift draws a circle. Click a shape to select it, drag it to move it, drag
   a corner to resize it, and press Delete to remove it
3. Against a bright sky, pull **Brightest** down until the overlay leaves the sky
   and stays on the bird — no halo. **Darkest** does the same for dark branches
4. Move the sliders. A mask's sliders add to the whole photo's, and only where the
   mask covers: Exposure +0.5 makes the bird half a stop brighter than the rest,
   and outside the mask nothing changes at all
5. **Invert** flips the mask to everything but your shapes. To keep the background
   exactly as shot while the whole photo is lifted for the bird, draw round the
   bird, invert, and take the same exposure back off

Up to 8 masks stack in order, the later one winning where they overlap. Sky and
Horizon stay whole-photo settings.

The first edit copies the untouched original to
`~/Pictures/photos/[timestamp]/unedited/`, and every later edit re-renders from
that copy, so adjustments never compound — reopening the editor brings back the
settings you last used. Edited photos are marked with an **EDITED** badge and a
✎ on their thumbnail; press **`c`** to see the original and the edit side by
side, and **Revert to Original** in the editor to undo the edit entirely.

JPEG camera settings (shutter speed, aperture, ISO, focal length) survive the
edit. RAW files cannot be edited — only their embedded preview is readable —
so the Edit button is disabled for them.

### 4. Export Raw Files

1. After saving selected photos, the **Export RAW** button becomes enabled
2. Keep your SD card connected
3. Click **Export RAW** to copy raw files (CR3 or ORF) from the SD card
4. Raw files are copied to `~/Pictures/photos/[timestamp]/selected/raw/`. One
   already imported into the session is moved there instead, leaving a symlink
5. The button shows how many raw files are still missing
6. Export status is displayed below the controls

### 5. Upload to a Gallery

1. Select (or save) a photo, then click **Upload to Gallery**
2. Give it a title and hashtags — both optional
   - `#film #goldenhour` splits on the hashes
   - `film, golden hour` splits on the commas, so multi-word tags survive
3. Pick an **Album** if the gallery has any. The choice stays put for the next
   upload, so a whole shoot only needs choosing once
4. Click **Upload**; a link to the published photograph appears in the toast

The photo is posted to `<GALLERY_BASE_URL>/api/upload` as `multipart/form-data`.
RAW files are uploaded as their embedded JPEG preview, since galleries take JPEG,
PNG and GIF only.

The album dropdown is filled from `<GALLERY_BASE_URL>/api/albums`, read fresh
each time the modal opens so an album created in the gallery mid-session is not
invisible here. A gallery with no albums — or one that cannot be reached — simply
leaves the dropdown out; the upload works the same without one.

### 6. Work in Any Folder

Collecting shots for a calendar, or have photos that never came off a card? Click
**Open Folder…** in the sidebar, click through to the folder (or type its path)
and press **Open This Folder**. Or start the app on it:

```bash
./backend-go/camera-rip -folder ~/Pictures/calendar
```

Everything above works on the folder where it is: select, save, edit, find blurry,
make GIFs, upload. Nothing is imported or copied into `~/Pictures/photos`, and the
import and SD card controls step aside while it is open.

- The folder stays in the directory dropdown, under **Folders**, until you press
  **Close Folder**, which changes nothing on disk. Reloading the page comes back
  to it
- Copied more photos in? Press **Refresh**
- **Save** moves the selected photos into a `selected/` folder inside it, leaving
  links behind, and edits keep the original in `unedited/`, just as in a session
- **Save** and **Export RAW** need a drive that supports symbolic links, so they
  don't work in a folder on a FAT or exFAT one, such as most USB sticks and
  memory cards; the message says so and nothing is moved
- **Delete from Disk** deletes the photos from that folder for good
- A photo that is a symlink to one elsewhere is replaced by a copy before it is
  edited or saved, so the photo it came from never changes
- If the folder already has its own `unedited/` file for a photo, or another
  program has changed a photo since you edited it here, editing it is refused
  rather than overwriting anything; the message says which file to move
- A file the folder already has in `selected/` is never overwritten either. It
  counts as saved only while it is identical to the photo; if an edit makes them
  differ, the photo stops showing as saved and a message says so
- **Export RAW** moves the raw files sitting beside the selected photos; it does
  not look on the SD card

Folders can only be opened in a browser on the computer Camera Rip runs on, at
`http://localhost:5001`, though an open one can be reviewed from any device that
can reach the app. Use `-folder` to open one on a remote machine.

### 7. Let an Agent Edit (MCP)

The server speaks the [Model Context Protocol](https://modelcontextprotocol.io)
at `http://localhost:5001/mcp`, so a local agent can drive the editor. With the
app running:

```bash
claude mcp add --transport http camera-rip http://localhost:5001/mcp
```

Then ask, for example: *"In the latest session, fix the blown-out sky on
100_IMG_0042.JPG but keep the heron bright."*

For clients that launch servers as a subprocess instead (Claude Desktop, etc.),
run the binary with `-mcp` — no web server is started and it speaks MCP on
stdin/stdout:

```json
{ "mcpServers": { "camera-rip": { "command": "/path/to/camera-rip", "args": ["-mcp"] } } }
```

| Tool | What it does |
| --- | --- |
| `list_sessions` | Sessions, newest first, with photo and selected counts |
| `list_photos` | Photos in a session, whether each is selected/editable, and its current edit |
| `analyze_photo` | A downscaled view plus tone statistics — percentiles, % clipped / crushed, mean colour, histogram — for the frame and its top, middle and bottom thirds |
| `preview_edit` | Renders proposed settings from the original and returns the image with before/after statistics. Writes nothing |
| `apply_edit` | Saves the edit exactly as the web editor would (original kept in `unedited/`, a photo in `selected/` updated) |
| `revert_edit` | Restores the original |

The settings are the editor's own: `exposure`, `highlights`, `shadows`, `sky`,
`horizon`, `black`, `temperature`, `tint`, `flip`, `crop` and `masks` (shapes, feather,
invert, tone range and their own sliders). The server hands the agent
a short recipe for a clipped sky (highlights first, then the sky pull, then a
shadow lift for the subject) and one for lifting the bird with a mask, and
`preview_edit` reports each mask's coverage with before/after statistics of the
pixels it covers, so the agent can check the bird moved and the rest did not. Highlights
already at 255 in the camera JPEG have no detail left; the agent can roll them
off to a smooth tone, but not invent texture.

The HTTP endpoint only accepts connections from the same machine, even though
the web UI is reachable from your LAN. Reload the photo in the browser to see an
edit an agent saved.

## Keyboard Shortcuts

- **`←` or `j`**: Previous photo
- **`→` or `k`**: Next photo
- **`s`**: Select current photo
- **`x`**: Unselect current photo
- **`h`**: Pin/unpin current photo for comparison
- **`d`**: Mark/unmark current photo for deletion
- **`o`**: With the current photo selected, mark/unmark the rest of its scene for deletion
- **`e`**: Edit current photo (crop, colour, tone, masks)
- **`c`**: Compare an edited photo against its original
- **`f`**: Toggle fullscreen
- **`Esc`**: Exit fullscreen, or clear the pinned/compared photo

## Directory Structure

```
~/Pictures/photos/
└── 2025-11-01_14-30-45/          # Import session
    ├── 100_IMG_0001.JPG          # Selected, so a symlink to selected/100_IMG_0001.JPG
    ├── 100_IMG_0002.JPG          # JPEGs prefixed with source folder number (e.g., 100_)
    ├── 101_IMG_0001.JPG          # Prevents collisions from multiple SD card folders (also a symlink)
    ├── .edits.json               # Crop/exposure/black settings behind each edited photo
    ├── unedited/                 # Untouched originals of edited photos
    │   └── 100_IMG_0001.JPG
    └── selected/                 # Selected photos
        ├── 100_IMG_0001.JPG      # Selected JPEGs
        ├── 101_IMG_0001.JPG
        └── raw/                  # Raw files
            ├── 100_IMG_0001.CR3  # Corresponding raw files (also prefixed)
            └── 101_IMG_0001.CR3
```

## Development

To run the frontend in development mode:

```bash
cd frontend
npm start
```

This will start the React development server on `http://localhost:3000` with hot-reloading.

## Makefile Commands

The project includes a Makefile with convenient commands:

- **`make install`**: Install frontend and backend dependencies
- **`make build`**: Build frontend and compile Go binary
- **`make run`**: Run the compiled binary
- **`make build-and-run`**: Build everything and start the server
- **`make update`**: Rebuild and replace `~/.local/bin/camera-rip`, the installed copy a desktop launcher runs
- **`make frontend`**: Build only the frontend
- **`make clean`**: Remove all build artifacts

## Continuous Integration

The project includes GitHub Actions CI that automatically:
- Checks Go code formatting (`gofmt`) and runs `go vet`
- Builds the Go backend
- Lints and builds the React frontend
- Runs frontend tests
- Creates a full production build and uploads the binary as an artifact

The CI runs on every push to `main`/`master` branches and on all pull requests.

## Camera Compatibility

Supports cameras whose SD cards follow the DCIM convention with brand-specific folder suffixes:

| Brand   | DCIM folders        | RAW extension |
| ------- | ------------------- | ------------- |
| Canon   | `100CANON`, `101CANON`, … | `.CR3` |
| Olympus | `100OLYMP`, `100OMSYS`, … | `.ORF` |

### Filename Collision Prevention
To prevent collisions when multiple folders have files with the same name (e.g., `IMG_0001.JPG` in both `100CANON` and `101CANON`), the app automatically prefixes filenames with the numeric part of their source directory (e.g., `100_IMG_0001.JPG`).

The app looks for:
- **JPEGs**: `.jpg` and `.jpeg` files
- **Raw files**: `.CR3` (Canon) and `.ORF` (Olympus)

### Adding Other Manufacturers
To support additional brands (e.g., Sony, Nikon, Fuji), edit the `supportedBrands` table in `backend-go/main.go` to add the camera's DCIM folder suffix and RAW extension. For example, Sony cameras use `100MSDCF` folders and `.ARW` raw files. If your camera uses a folder naming convention that isn't a 3-digit prefix plus 5-letter suffix, you may also need to adjust `getDCIMPrefix()` and `splitPrefixedFilename()`.
