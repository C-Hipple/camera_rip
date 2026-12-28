.PHONY: all clean build frontend backend run install update

# Where `make update` installs the binary, for a desktop launcher to run
BINDIR ?= $(HOME)/.local/bin
# The systemd user unit such a launcher runs the server in, if it uses one
UNIT ?= camera-rip

# Default target
all: build

# Install dependencies
install:
	@echo "Installing frontend dependencies..."
	cd frontend && npm install
	@echo "Installing Go dependencies..."
	cd backend-go && go mod download

# Build frontend
frontend:
	@echo "Building frontend..."
	cd frontend && npm run build

# Copy frontend build to backend-go directory
copy-frontend: frontend
	@echo "Copying frontend build to backend-go..."
	rm -rf backend-go/frontend
	mkdir -p backend-go/frontend
	cp -r frontend/build backend-go/frontend/build

# Build Go backend
backend: copy-frontend
	@echo "Building Go backend..."
	cd backend-go && go build -o camera-rip .

# Build everything
build: backend
	@echo "Build complete! Binary is at backend-go/camera-rip"

# Rebuild and replace the installed binary, restarting the server if it is running as $(UNIT)
update: install build
	@mkdir -p "$(BINDIR)"
	install -m 755 backend-go/camera-rip "$(BINDIR)/camera-rip"
	@if systemctl --user is-active -q $(UNIT) 2>/dev/null; then \
		systemctl --user restart $(UNIT) && echo "Restarted the running server."; \
	fi
	@echo "Updated $(BINDIR)/camera-rip"

# Run the application (without rebuilding)
run:
	@echo "Starting camera-rip server..."
	cd backend-go && ./camera-rip

# Build and run the application
build-and-run: build
	@echo "Starting camera-rip server..."
	cd backend-go && ./camera-rip

# Clean build artifacts
clean:
	@echo "Cleaning build artifacts..."
	rm -rf frontend/build
	rm -rf backend-go/frontend
	rm -f backend-go/camera-rip
	@echo "Clean complete!"


# Run backend in dev mode (skips frontend build/copy)
dev-backend:
	@echo "Starting backend in dev mode..."
	cd backend-go && env -u GOROOT go run . -dev

# Run frontend in dev mode
dev-frontend:
	@echo "Starting frontend in dev mode..."
	cd frontend && npm start
