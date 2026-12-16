# Complete Full-Stack Setup Guide

**MoreInLaw - Online** - Frontend + Rust Backend + Paywall Server Setup

**Date:** 2026-06-17  
**Status:** ✅ Ready to Deploy

---

## 📋 Table of Contents

1. [Prerequisites](#prerequisites)
2. [Environment Setup](#environment-setup)
3. [Frontend Setup (React/TypeScript)](#frontend-setup)
4. [Rust Backend Setup](#rust-backend-setup)
5. [Paywall Server Setup](#paywall-server-setup)
6. [Running All Services](#running-all-services)
7. [Testing](#testing)
8. [Troubleshooting](#troubleshooting)

---

## ⚙️ Prerequisites

### 1. Node.js & npm (Frontend)

```bash
# Check Node.js version
node --version  # Should match webrtc/.nvmrc (v22.22.0)
npm --version

# If not installed, or the wrong version:
# nvm install && nvm use   (from webrtc/, reads .nvmrc)
```

### 2. Rust & Cargo (Backend)

```bash
# Check Rust version
rustc --version  # Should show 1.92.0
cargo --version

# If not installed or wrong version:
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
rustup install 1.92.0
rustup default 1.92.0
```

### 3. PostgreSQL Database

```bash
# Test connection
psql -h <machine-ip> -U auto_admin -d auto_db -c "SELECT 1"

# Should connect successfully (enter password from .env when prompted)
```

### 4. Docker (Optional - for testing)

```bash
docker --version      # Should be 29.5+
docker compose version
```

### 5. Additional Tools

```bash
# SQLx CLI (for database management)
cargo install sqlx-cli --no-default-features --features postgres

# OpenSSL (for HTTPS certificates)
# macOS: brew install openssl
# Linux: sudo apt-get install libssl-dev

# mkcert (for local trusted HTTPS certificates)
# Visit: https://github.com/FiloSottile/mkcert
```

---

## 🔧 Environment Setup

### Step 1: Navigate to Project Root

```bash
cd <repo-root>
```

### Step 2: Navigate to webrtc Directory

```bash
cd webrtc/
```

### Step 3: Verify / Create .env

> **There is no separate root-level `.env`.** A single `webrtc/.env` serves both the frontend
> (`VITE_*` vars) and the Rust backend (`src-rust/.env` is a symlink to this same file).
> `DATABASE_URL`, `AUTODRAFTER_SECRET`, and `CHAT_ENCRYPTION_KEY` are **required — the backend
> panics at startup without them.** See `webrtc/.env.example` for the full, current list.

```bash
# Check if it already exists:
cat .env

# If missing or incomplete, create it:
cat > .env << 'EOF'
# Frontend API Configuration
VITE_API_URL=https://localhost:6969
VITE_WS_URL_QUILL=https://localhost:1234
VITE_WS_URL_PEER=https://localhost:9000/peerjs
VITE_PAYWALL_SERVER_URL=http://localhost:8084

# Backend — required, backend panics at startup without these:
DATABASE_URL=postgres://auto_admin:***@<machine-ip>:5432/auto_db
AUTODRAFTER_SECRET=<64-char hex secp256k1 private key — ask team>
CHAT_ENCRYPTION_KEY=<shared 64-char hex — ask team>

# Authentication
JWT_SECRET=<ask team>

# AWS Configuration (if using S3)
AWS_ACCESS_KEY_ID=<ask team>
AWS_SECRET_ACCESS_KEY=<ask team>
AWS_REGION=ap-southeast-1

# Screening Model — set these to wherever onnxruntime and the model directory
# actually live on your machine; there is no universal default path.
ORT_DYLIB_PATH=<path to libonnxruntime.so, see `python3 -c "import onnxruntime, os; print(os.path.join(os.path.dirname(onnxruntime.__file__), 'capi'))"`>
SCREENING_MODEL_DIR=<repo-root>/webrtc/src-rust/models/gemma4-e2b-onnx-q4

# Server
USE_HTTPS=true
EOF

echo "✅ .env created"
```

---

## 🎨 Frontend Setup (React/TypeScript)

### Step 1: Set Node.js Version

```bash
# From webrtc/ directory
cat .nvmrc  # Check which version is pinned

# Install and use that version
nvm install
nvm use

# Verify
node --version
npm --version
```

### Step 2: Install Dependencies

```bash
# From webrtc/ directory
npm install

# This installs all packages from package.json
# Includes: React, TypeScript, Vite, Bootstrap, WebRTC libraries, etc.
```

**Expected output:**
```
added XXX packages in XXm
```

### Step 3: Generate HTTPS Certificates

```bash
# From webrtc/ directory
# Install mkcert first if you haven't:
# https://github.com/FiloSottile/mkcert

# Generate certificates
mkcert -install
mkcert localhost 127.0.0.1 ::1

# Creates:
# - localhost+2.pem (certificate)
# - localhost+2-key.pem (private key)

echo "✅ HTTPS certificates generated"
```

### Step 4: Build Frontend (Optional - for production)

```bash
# From webrtc/ directory
npm run build

# Creates dist/ directory with optimized build
```

---

## 🦀 Rust Backend Setup

### Step 1: Rust Version Check

```bash
rustc --version  # Must be 1.92.0

# If not, downgrade:
rustup install 1.92.0
rustup default 1.92.0
```

### Step 2: Navigate to Rust Workspace

```bash
cd <repo-root>/webrtc/src-rust
```

### Step 3: Build Entire Workspace

```bash
# Build both backend and paywall packages
cargo build --workspace

# First build takes 2-3 minutes
# Subsequent builds are faster (incremental)
```

**Expected output:**
```
Finished `dev` profile [unoptimized + debuginfo] target(s) in 2m 45s
```

### Step 4: Verify Database Connection

```bash
# The build should compile successfully
# This means the database schema is correct

# Optional: Inspect database
cd ../
psql -h <machine-ip> -U auto_admin -d auto_db -c "\dt"  # List tables
```

---

## 💰 Paywall Server Setup

The paywall server is now integrated into the Rust workspace under `src-rust/paywall/`.

### Step 1: Verify Structure

```bash
cd <repo-root>/webrtc/src-rust

# Verify both packages exist
ls -la | grep -E "Cargo|rust-toolchain|paywall|src"

# Output should show:
# - Cargo.toml (workspace root)
# - Cargo.lock
# - rust-toolchain.toml
# - src/ (main backend)
# - paywall/ (payment service)
```

### Step 2: Build Paywall Package

```bash
# From src-rust/ directory
cargo build -p paywall

# Builds only the paywall package (faster)
```

### Step 3: Verify Tests

```bash
# From src-rust/ directory
cargo test -p paywall --no-run

# Compiles tests without running them
# Good for verification
```

---

## 🚀 Running All Services

### Terminal 1: Frontend Development Server

```bash
cd <repo-root>/webrtc

# Start dev server with Vite
npm run dev

# Expected output:
# ➜  local:   https://localhost:5173/
# ➜  press h + enter to show help
```

**Frontend will be available at:** `https://localhost:5173`

---

### Terminal 2: Rust Backend

```bash
cd <repo-root>/webrtc/src-rust

# Run main backend
cargo run

# Expected output:
# Server running at http://localhost:6969
# Connected to database
```

**Backend API will be available at:** `https://localhost:6969`

---

### Terminal 3: Paywall Server

```bash
cd <repo-root>/webrtc/src-rust

# Run paywall service
cargo run -p paywall

# Expected output:
# 🚀 Lightning Paywall running at http://localhost:8084
# 💰 Platform fee: 10.0%
# 🏦 Platform wallet: regtest@<machine-ip>
# ₿  BTCPay Server: http://<machine-ip>
```

**Paywall API will be available at:** `http://localhost:8084`

---

### Terminal 4: Yjs WebSocket Server (Optional)

For real-time document collaboration, you may need to run Yjs server:

```bash
cd <repo-root>/webrtc

# Check if it's in package.json scripts
npm run yjs

# Or run directly:
# node node_modules/.bin/y-websocket-server
```

**Yjs server will be available at:** `ws://localhost:1234`

---

## 🧪 Testing

### Option 1: Frontend Unit Tests

```bash
cd <repo-root>/webrtc

# Run Jest tests
npm test

# Watch mode
npm test -- --watch
```

### Option 2: Frontend Linting

```bash
cd <repo-root>/webrtc

# Run ESLint
npm run lint

# Fix issues automatically
npm run lint -- --fix
```

### Option 3: TypeScript Check

```bash
cd <repo-root>/webrtc

# Check TypeScript compilation
npx tsc --noEmit
```

### Option 4: Backend Unit Tests

```bash
cd <repo-root>/webrtc/src-rust

# Run all Rust tests
cargo test --workspace

# Run only backend tests
cargo test -p src-rust

# Run only paywall tests
cargo test -p paywall

# Run specific test
cargo test -p paywall invoice_service_e2e
```

### Option 5: Docker Integration Testing

```bash
cd <repo-root>/webrtc

# Create test environment
cat > .env.test << 'EOF'
USE_HTTPS=false
DATABASE_URL=postgres://test_user:test_pass@test-db:5432/auto_drafter_test
JWT_SECRET=<ask team>
POSTGRES_DB=auto_drafter_test
POSTGRES_USER=test_user
POSTGRES_PASSWORD=test_pass
EOF

# Build containers
docker compose build

# Run tests
docker compose --env-file .env.test up --exit-code-from newman --abort-on-container-exit
```

### Option 6: Manual API Testing with Postman

```bash
# Open Postman (https://www.postman.com/)
# 
# 1. Import collection:
#    - Click Import > Upload the files in webrtc/postman/collections/
#
# 2. Import environment:
#    - Click Environments > Import webrtc/postman/environment.json
#
# 3. Test endpoints:
#    - Select environment from dropdown
#    - Send requests to test API
```

---

## 🔗 Service Integration Testing

### Test Frontend → Backend Connection

```bash
# 1. Start all services (see Running All Services section)

# 2. Open browser: https://localhost:5173
# 
# 3. Check browser console for errors (F12 → Console)
#
# 4. Try login or any API call
#    - Should see network requests in DevTools
#    - Should connect to https://localhost:6969
```

### Test Backend → Database Connection

```bash
# 1. Check backend logs for messages like:
#    "Connected to database"
#
# 2. Run a simple query:
psql -h <machine-ip> -U auto_admin -d auto_db -c "SELECT COUNT(*) FROM users;"

# 3. Verify paywall can connect:
#    - Paywall logs should show successful DB connection
```

### Test Paywall → BTCPay Connection

```bash
# 1. Check paywall logs for:
#    "BTCPay Server: http://<machine-ip>"
#
# 2. Test BTCPay API:
curl -H "Authorization: token <ask team>" \
  http://<machine-ip>/api/v1/stores

# 3. Create a test invoice:
curl "http://localhost:8084/generate-invoice?lawyer_id=1" | jq
```

---

## 📊 Full-Stack Quick Reference

| Component | Port | Start Command | Status Check |
|-----------|------|---------------|--------------|
| **Frontend** | 5173 | `npm run dev` | https://localhost:5173 |
| **Backend** | 6969 | `cargo run` | https://localhost:6969/health |
| **Paywall** | 8084 | `cargo run -p paywall` | http://localhost:8084/status |
| **Yjs** | 1234 | `npm run yjs` | ws://localhost:1234 |
| **Database** | 5432 | Running (external) | `psql -h <machine-ip> ...` |
| **BTCPay** | 80/443 | Running (external) | http://<machine-ip> |

---

## 🚨 Troubleshooting

### Frontend Issues

#### "Module not found" / npm install fails

```bash
# Clean install
rm -rf node_modules package-lock.json
npm install
```

#### TypeScript errors

```bash
# Check TS compilation
npx tsc --noEmit

# Fix with eslint
npm run lint -- --fix
```

#### Vite dev server won't start

```bash
# Port 5173 might be in use
lsof -i :5173
kill -9 <PID>

# Or change port in vite.config.ts
```

---

### Backend Issues

#### Compilation fails with dependency errors

```bash
# Clean build
cargo clean
cargo build --workspace

# Update dependencies
cargo update
```

#### Database connection refused

```bash
# Verify PostgreSQL is running
ping <machine-ip>

# Check .env has correct credentials
grep DATABASE_URL ../.env

# Test connection
psql -h <machine-ip> -U auto_admin -d auto_db -c "SELECT 1"
```

#### Port already in use

```bash
# Kill existing process
lsof -i :6969
kill -9 <PID>

# Or use different port
RUST_LOG=debug cargo run
```

---

### Paywall Issues

#### BTCPay connection fails

```bash
# Verify BTCPay is running
curl -I http://<machine-ip>

# Check API key
curl -H "Authorization: token YOUR_API_KEY" \
  http://<machine-ip>/api/v1/stores

# Verify credentials in .env
grep BTCPAY <repo-root>/.env
```

#### Port 8084 already in use

```bash
lsof -i :8084
kill -9 <PID>
```

---

### General Issues

#### NPM/Node version conflicts

```bash
# Use nvm to manage versions
nvm list
nvm install 18.19.0
nvm use 18.19.0
```

#### Rust version is wrong

```bash
rustc --version

# If not 1.92.0:
rustup install 1.92.0
rustup default 1.92.0
rustc --version  # Verify
```

#### HTTPS certificate issues

```bash
# Regenerate certificates
cd <repo-root>/webrtc
rm localhost+2* 2>/dev/null
mkcert -install
mkcert localhost 127.0.0.1 ::1
```

---

## 📚 Related Documentation

- **payments/PAYWALL_SETUP.md** - Detailed paywall server configuration
- **historical_docs/NEW_CHANGES.md** - Summary of all changes made
- **CLAUDE.md** - Architecture and development guidance
- **README.md** - Project overview and tech stack

---

## ✅ Verification Checklist

Before considering setup complete:

- [ ] Node.js v18+ installed
- [ ] Rust 1.92.0 installed
- [ ] PostgreSQL accessible
- [ ] BTCPay Server accessible
- [ ] .env file configured (root and webrtc)
- [ ] HTTPS certificates generated
- [ ] npm install completed successfully
- [ ] cargo build --workspace succeeded
- [ ] Frontend dev server starts (`npm run dev`)
- [ ] Backend server starts (`cargo run`)
- [ ] Paywall server starts (`cargo run -p paywall`)
- [ ] Can access https://localhost:5173 (frontend)
- [ ] Can access https://localhost:6969 (backend)
- [ ] Can access http://localhost:8084 (paywall)
- [ ] Postman collection imported
- [ ] Tests pass (`cargo test`)

---

## 🎉 Success Indicators

### Frontend Ready
```
➜  local:   https://localhost:5173/
➜  press h + enter to show help
```

### Backend Ready
```
Server running on 0.0.0.0:6969
Database connected
```

### Paywall Ready
```
🚀 Lightning Paywall running at http://localhost:8084
💰 Platform fee: 10.0%
```

### All Systems Go ✅
- Frontend accessible and responsive
- Backend API responding to requests
- Paywall service creating invoices
- Tests passing
- Database operations working
- BTCPay integration active

---

**🚀 Setup Complete! You're ready to develop and test MoreInLaw - Online.**

