# Paywall Server Setup & Configuration Guide

## Overview

This guide covers how to properly set up and run the **Paywall Server** (Lightning + On-Chain payment processor) using the BTCPay implementation.

---

## 📋 Current Configuration Status

Your `.env` file is already configured with:

| Variable | Current Value | Purpose |
|----------|---------------|---------|
| `DATABASE_URL` | `postgres://auto_admin:...@<machine-ip>:5432/auto_db` | PostgreSQL connection |

---

## ⚙️ Prerequisites

Before running the paywall server, ensure:

### 1. **Rust & Cargo Installed (Must be 1.92.0)**

```bash
rustc --version  # Should show 1.92.0
cargo --version
```

#### ⚠️ If You Have a Different Rust Version

The project **requires Rust 1.92.0** exactly. If you have a different version (e.g., 1.93.1), you must downgrade:

```bash
# Check your current version
rustc --version

# If it's NOT 1.92.0, downgrade using rustup:
rustup install 1.92.0
rustup default 1.92.0

# Verify it's now 1.92.0
rustc --version
```

#### If Rust is Not Installed

Use [rustup](https://rustup.rs/):
```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# Then set the correct version
rustup install 1.92.0
rustup default 1.92.0
```

#### Why 1.92.0?

The project uses `rust-toolchain.toml` to enforce version 1.92.0:

```toml
# webrtc/paywall-server/rust-toolchain.toml
[toolchain]
channel = "1.92.0"
```

This ensures consistency across the team and prevents compatibility issues with dependencies.

### 2. **PostgreSQL Database Accessible**

The paywall server needs to connect to your PostgreSQL database:

```bash
# Test connection (replace with your password)
psql -h <machine-ip> -U auto_admin -d auto_db -c "SELECT 1"
```

**If fails:** Ensure PostgreSQL is running at `<machine-ip>:5432`

### 3. **BTCPay Server Accessible**

The paywall server communicates with BTCPay:

```bash
# Test connectivity
curl -I http://<machine-ip>

# Or test API access
curl -H "Authorization: token <ask team>" \
  http://<machine-ip>/api/v1/stores
```

**If fails:** Check:
- BTCPay is running at `http://<machine-ip>`
- API key is valid
- Store ID is correct

### 4. **Node.js & npm (Optional - for testing frontend integration)**

```bash
node --version  # v18+
npm --version
```

---

## 🚀 Running the Paywall Server

### Step 1: Navigate to Workspace Root (src-rust)

```bash
# Navigate to workspace root (src-rust contains both backend and paywall)
cd <repo-root>/webrtc/src-rust
```

### Step 2: Ensure Rust Toolchain is Available

The `rust-toolchain.toml` pins the Rust version:

```bash
# This automatically downloads the correct version
cargo --version

# If needed, update rustup
rustup update
```

### Step 3: Build Dependencies (First Time Only)

```bash
# This generates the Cargo.lock file and downloads all dependencies
cargo build
```

**Note:** First build takes ~2-3 minutes. Subsequent builds are faster.

### Step 4: Run the Server

```bash
cargo run
```

**Expected output:**
```
🚀 Lightning Paywall running at http://localhost:8084
💰 Platform fee: 10.0%
🏦 Platform wallet: regtest@<machine-ip>
₿  BTCPay Server: http://<machine-ip>
🏪 BTCPay Store: <ask team>

🚀 BTCPay On-chain Forwarder started
⏱️  Check interval: 60 seconds
📊 Forward trigger: paid = TRUE (BTCPay Settled)
```

### Step 5: Verify Server is Running

In another terminal:

```bash
# Test basic connectivity
curl http://localhost:8084

# Test invoice endpoint
curl "http://localhost:8084/generate-invoice?lawyer_id=1"
```

---

## 📊 Environment Variables Explained

### Database Configuration

```env
DATABASE_URL=postgres://auto_admin:PASSWORD@<machine-ip>:5432/auto_db
```

- **Format:** `postgres://username:password@host:port/database`
- **Connection test:** `psql -h <machine-ip> -U auto_admin -d auto_db`

### Server Configuration

```env
RUST_LOG=info
PORT=8084
```

- **RUST_LOG:** Logging level (info, debug, warn, error)
- **PORT:** Server listen port (default 8084)

---

## 🧪 Testing the Paywall Server

### Run Integration Tests

```bash
# From workspace root (src-rust directory)
cd <repo-root>/webrtc/src-rust

# Run all tests (both packages)
cargo test --workspace

# Run only paywall tests
cargo test -p paywall

# Run specific test
cargo test -p paywall invoice_service_e2e

# Run with output
cargo test -p paywall -- --nocapture
```

### Manual Testing with curl

#### 1. Generate Lightning Invoice

```bash
curl -X GET "http://localhost:8084/generate-invoice?lawyer_id=1"

# Response:
# {
#   "invoice_id": 123,
#   "bolt11": "lnbc...",
#   "payment_hash": "abc123...",
#   "qr_svg": "<svg>...</svg>",
#   "expires_at": "2026-06-17T15:00:00"
# }
```

#### 2. Check Payment Status

```bash
curl -X GET "http://localhost:8084/check-payment?invoice_id=123"

# Response:
# {
#   "paid": false,
#   "forwarded_to_lawyer": false,
#   "created_at": "2026-06-17T14:55:00"
# }
```

#### 3. Generate On-Chain Payment

```bash
curl -X GET "http://localhost:8084/generate-onchain-payment?lawyer_id=1"

# Response:
# {
#   "payment_id": 456,
#   "address": "bcrt1q...",
#   "qr_svg": "<svg>...</svg>",
#   "expires_at": "2026-06-17T15:00:00"
# }
```

#### 4. Create Pro Bono Code

```bash
curl -X POST "http://localhost:8084/generate-monthly-probono-code" \
  -H "Content-Type: application/json" \
  -d '{
    "lawyer_id": 1,
    "description": "Free consultation",
    "valid_month": 6,
    "valid_year": 2026
  }'

# Response:
# {
#   "code": "PB20260601ABC",
#   "valid_month": 6,
#   "valid_year": 2026,
#   "message": "Pro bono code generated"
# }
```

### Manual Testing with Postman

1. **Import Postman Collection:**
   - Open Postman
   - Click `Import` → Upload the files in `webrtc/postman/collections/`

2. **Set Base URL:**
   - Environment: `VITE_PAYWALL_SERVER_URL=http://localhost:8084`

3. **Available Requests:**
   - Invoice endpoints (POST/GET)
   - Pro Bono endpoints (POST/GET)
   - On-Chain endpoints (GET)

---

## 📁 Key Files & Directories

| Path | Purpose |
|------|---------|
| `webrtc/src-rust/` | Workspace root (houses both backend and paywall) |
| `webrtc/src-rust/Cargo.toml` | Workspace root configuration |
| `webrtc/src-rust/paywall/src/main.rs` | Paywall server entry point |
| `webrtc/src-rust/paywall/src/config.rs` | Configuration management |
| `webrtc/src-rust/paywall/src/services/btcpay.rs` | BTCPay API client (36 KB) |
| `webrtc/src-rust/paywall/src/handlers/` | HTTP endpoint handlers |
| `webrtc/src-rust/paywall/tests/` | Integration tests |
| `webrtc/src-rust/paywall/Cargo.toml` | Paywall package dependencies |
| `webrtc/src-rust/rust-toolchain.toml` | Rust 1.92.0 pinned |
| `<repo-root>/.env` | Environment variables |

---

## 🔄 Background Tasks

Two background tasks run automatically when the server starts:

### 1. Invoice Cleanup Task
```
Trigger:    Every 30 seconds
Action:     Deletes expired invoices (>5 minutes old)
Status:     Unpaid and not forwarded
Logging:    Prints count of deleted invoices
```

### 2. On-Chain Payment Forwarder
```
Trigger:    Every 60 seconds
Action:     Forwards confirmed payments to lawyer wallets
Criteria:   payment.paid = TRUE (BTCPay confirmed)
Retry:      Auto-retry up to 5 times with 2s delay
Logging:    Tracks forward attempts and errors
```

---

## 🚨 Troubleshooting

### Issue: "Wrong Rust version (e.g., 1.93.1 instead of 1.92.0)"

**Solution:**
```bash
# Check current version
rustc --version

# If it shows 1.93.1 or higher, downgrade to 1.92.0
rustup install 1.92.0
rustup default 1.92.0

# Verify it's correct
rustc --version  # Should show: rustc 1.92.0

# Clean and rebuild
cargo clean
cargo build
```

**Why this matters:**

- Dependencies may have breaking changes between minor versions
- The `rust-toolchain.toml` file enforces 1.92.0
- Compilation errors often occur due to version mismatch

---

### Issue: "Database connection failed"

**Solution:**
```bash
# 1. Check PostgreSQL is running
ping <machine-ip>

# 2. Test connection
psql -h <machine-ip> -U auto_admin -d auto_db

# 3. Verify DATABASE_URL in .env
grep DATABASE_URL <repo-root>/.env
```

### Issue: "BTCPay connection failed"

**Solution:**
```bash
# 1. Check BTCPay is running
curl -I http://<machine-ip>

# 2. Verify API key is valid
curl -H "Authorization: token YOUR_API_KEY" \
  http://<machine-ip>/api/v1/stores

# 3. Check .env variables
grep BTCPAY <repo-root>/.env
```

### Issue: "Port 8084 already in use"

**Solution:**
```bash
# 1. Find process using port 8084
lsof -i :8084

# 2. Kill the process
kill -9 <PID>

# 3. Or change port in .env
echo "PORT=8085" >> .env
```

### Issue: "Compilation fails with dependency errors"

**Solution:**
```bash
# 1. Clean build artifacts
cargo clean

# 2. Update Rust toolchain
rustup update

# 3. Rebuild
cargo build
```

---

## 📚 API Reference

### Lightning Invoices

| Endpoint | Method | Params | Description |
|----------|--------|--------|-------------|
| `/generate-invoice` | GET | `lawyer_id` | Create Lightning invoice |
| `/check-payment` | GET | `invoice_id` | Check payment status |

### Pro Bono Codes

| Endpoint | Method | Body | Description |
|----------|--------|------|-------------|
| `/generate-monthly-probono-code` | POST | JSON | Create monthly code |
| `/get-lawyer-monthly-probono-codes` | GET | `lawyer_id` | List lawyer's codes |
| `/validate-monthly-probono-code` | POST | `code` | Verify code validity |
| `/use-monthly-probono-code` | POST | `code`, `user_id` | Redeem code |
| `/get-user-probono-usage` | GET | `user_id` | Check usage history |

### On-Chain Payments

| Endpoint | Method | Params | Description |
|----------|--------|--------|-------------|
| `/generate-onchain-payment` | GET | `lawyer_id` | Create payment address |
| `/check-onchain-payment` | GET | `payment_id` | Check status |
| `/get-user-onchain-payments` | GET | `user_id` | List user payments |

---

## 🔗 Integration with Frontend

The frontend connects to the paywall server via:

```env
VITE_PAYWALL_SERVER_URL=http://localhost:8084
```

**Frontend requests example:**
```javascript
const response = await fetch(
  `${process.env.VITE_PAYWALL_SERVER_URL}/generate-invoice?lawyer_id=1`
);
const invoice = await response.json();
```

---

## 📖 Related Documentation

- **Architecture:** See `<repo-root>/CLAUDE.md`
- **Changes Made:** See `historical_docs/NEW_CHANGES.md`
- **API Tests:** See `<repo-root>/webrtc/postman/`
- **Full README:** See `<repo-root>/README.md`

---

## ✅ Quick Start Checklist

- [ ] Rust 1.92.0 installed (`rustc --version`)
- [ ] PostgreSQL accessible (`psql` connection test)
- [ ] BTCPay Server running (`curl http://<machine-ip>`)
- [ ] `.env` file configured with credentials
- [ ] Navigate to `webrtc/src-rust/` (workspace root)
- [ ] Run `cargo build` (builds both packages)
- [ ] Run `cargo run -p paywall` (start paywall server)
- [ ] Verify server at `http://localhost:8084`
- [ ] Run tests with `cargo test -p paywall`

---

**Setup Complete!** Your paywall server is ready to handle Lightning and On-Chain payments via BTCPay. 🎉

