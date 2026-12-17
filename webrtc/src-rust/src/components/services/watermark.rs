//! The lawyer's watermarked copy of an approved affidavit or ID card.
//!
//! Each file gets the instance's logo (or product name) large and faint in the middle, a footer
//! line, and a signed QR in the bottom-right corner. Images are drawn on and re-encoded in their
//! own format; PDFs get the same marks as image XObjects and text on every page. Output depends
//! only on the inputs, apart from the QR's Schnorr signature; the stamped bytes are hashed
//! afterwards (`watermark_hash`), so that is harmless.
//!
//! The QR is how a later submission of the copy is recognised even when it was re-photographed
//! or re-encoded: it names the issuing key, the lawyer and the approved submission, signed.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::NaiveDate;
use image::{DynamicImage, GrayImage, ImageFormat, Rgba, RgbaImage};
use imageproc::drawing::{draw_text_mut, text_size};
use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use nostr::nips::nip19::ToBech32;
use nostr::secp256k1::{schnorr::Signature, Message, XOnlyPublicKey};
use nostr::{Keys, PublicKey};
use qrcode::{Color, EcLevel, QrCode};
use rusttype::{Font, Scale};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tracing::{error, info};

use crate::components::api::lawyer_onboarding::{read_evidence, sniff_evidence_type};
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::brand_icon::{
    display_logo, tile_ink_token, BrandColors, ThemeMode,
};
use crate::components::services::evidence_keys::{
    encrypt_object, generate_file_key, service_keys, wrap_for_storage,
};
use crate::components::services::identity_store;

const FONT_REGULAR: &[u8] = include_bytes!("../../../assets/fonts/LiberationSans-Regular.ttf");

const DEFAULT_PRODUCT_NAME: &str = "MoreInLaw";
/// Refuses decoding anything larger; evidence is a scan or photo, never this big.
const MAX_PIXELS: u64 = 80_000_000;
const JPEG_QUALITY: u8 = 90;

/// Centre mark opacity, out of 255 (~15%).
const MARK_ALPHA: u32 = 38;
/// Logo box as a share of the shorter side; a text mark is 1.5x this wide.
const MARK_SHARE: f32 = 0.40;
/// Footer strip: white at this opacity out of 255.
const STRIP_ALPHA: u32 = 200;
const QR_SHARE: f32 = 0.12;
const QR_MAX_SHARE: f32 = 0.30;
const QR_QUIET_MODULES: u32 = 3;
const QR_MIN_MODULE_PX: u32 = 3;
const QR_PREFIX: &str = "MIL1";

const PDF_MARK_NAME: &str = "WMMark";
const PDF_QR_NAME: &str = "WMQr";
const PDF_GS_NAME: &str = "GSWM";
const PDF_FONT_NAME: &str = "FMarkWM";
const PDF_MAX_FONT_PT: f32 = 8.0;
const PDF_CHAR_EM: f32 = 0.6;
const PDF_MARGIN_PT: f32 = 10.0;
/// Resolution the centre mark is rasterised at for a PDF (its shorter side).
const PDF_MARK_RASTER: u32 = 1000;
const PDF_QR_MODULE_PX: u32 = 4;

#[derive(Debug, thiserror::Error)]
pub enum StampError {
    #[error("not an image or PDF this can stamp")]
    Unsupported,
    #[error("file could not be read: {0}")]
    Read(String),
    #[error("stamped file could not be written: {0}")]
    Write(String),
}

/// Everything a stamp draws.
pub struct StampSpec {
    pub product_name: String,
    /// Logo image bytes (PNG, JPEG or WebP). Unset or unreadable falls back to the name.
    pub logo: Option<Vec<u8>>,
    pub footer: String,
    pub qr_text: String,
}

/// `Verified by <product> · <YYYY-MM-DD> · ref <XXXX-XXXX>`, the ref being the first 8 hex of
/// the submission's reviewed hash.
pub fn footer_text(product: &str, date: NaiveDate, reviewed_hash: &str) -> String {
    let head: String = reviewed_hash.chars().take(8).collect();
    let (a, b) = head.split_at(head.len().min(4));
    format!(
        "Verified by {} \u{b7} {} \u{b7} ref {a}-{b}",
        product.trim(),
        date.format("%Y-%m-%d")
    )
}

// ---------- signed QR ----------

/// What the QR says. Field names are one letter to keep the code small enough to scan.
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone)]
pub struct QrPayload {
    /// Signer pubkey, hex.
    pub k: String,
    /// Lawyer pubkey, hex.
    pub l: String,
    /// Approved submission id.
    pub s: i64,
    /// Date, `YYYY-MM-DD`.
    pub d: String,
    /// `reviewed_hash` of that submission.
    pub r: String,
}

fn digest_message(payload: &[u8]) -> Message {
    Message::from_digest(Sha256::digest(payload).into())
}

/// `MIL1.<base64url(payload)>.<base64url(signature)>`, BIP-340 over SHA-256 of the payload bytes.
pub fn sign_qr(signer: &Keys, payload: &QrPayload) -> Result<String, StampError> {
    let bytes = serde_json::to_vec(payload).map_err(|e| StampError::Write(e.to_string()))?;
    let sig = signer.sign_schnorr(&digest_message(&bytes));
    Ok(format!(
        "{QR_PREFIX}.{}.{}",
        URL_SAFE_NO_PAD.encode(&bytes),
        URL_SAFE_NO_PAD.encode(sig.as_ref())
    ))
}

/// The payload of a QR text, if it is ours in form and its signature matches the key it names.
pub fn verify_qr(text: &str) -> Option<QrPayload> {
    let mut parts = text.trim().split('.');
    let (prefix, body, sig) = (parts.next()?, parts.next()?, parts.next()?);
    if prefix != QR_PREFIX || parts.next().is_some() {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(body).ok()?;
    let sig = Signature::from_slice(&URL_SAFE_NO_PAD.decode(sig).ok()?).ok()?;
    let payload: QrPayload = serde_json::from_slice(&bytes).ok()?;
    let signer = XOnlyPublicKey::from_slice(&hex::decode(&payload.k).ok()?).ok()?;
    nostr::SECP256K1
        .verify_schnorr(&sig, &digest_message(&bytes), &signer)
        .ok()?;
    Some(payload)
}

/// Info-dictionary key carrying the same signed text as the PDF's QR.
const PDF_STAMP_KEY: &[u8] = b"MoreInLawStamp";

/// The verified stamp in a PDF's Info dictionary; an unparseable PDF or a missing or bad entry
/// is simply no stamp.
///
/// A bounded byte scan, not a PDF parse: the file is untrusted, and a crafted one could make a
/// full parse (object streams, decompression) cost unbounded CPU and memory. The signature is
/// what proves the stamp, so where it sits in the file doesn't matter.
fn recognise_pdf(bytes: &[u8]) -> Option<QrPayload> {
    let mut key = Vec::with_capacity(PDF_STAMP_KEY.len() + 1);
    key.push(b'/');
    key.extend_from_slice(PDF_STAMP_KEY);
    let mut from = 0;
    for _ in 0..MAX_PDF_STAMP_HITS {
        let at = from + find(&bytes[from..], &key)?;
        from = at + key.len();
        if let Some(text) = literal_after(&bytes[from..]) {
            if let Some(payload) = verify_qr(text) {
                return Some(payload);
            }
        }
    }
    None
}

/// Occurrences of the key checked before giving up, so a file full of decoys stays cheap.
const MAX_PDF_STAMP_HITS: usize = 8;
/// Longest stamp text accepted; a real one is a few hundred bytes.
const MAX_PDF_STAMP_LEN: usize = 2048;

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// The `(…)` literal string right after a key: whitespace, `(`, then base64url and dots only.
fn literal_after(rest: &[u8]) -> Option<&str> {
    let start = rest
        .iter()
        .take(64)
        .position(|b| !b.is_ascii_whitespace())?;
    if rest.get(start) != Some(&b'(') {
        return None;
    }
    let body = &rest[start + 1..rest.len().min(start + 1 + MAX_PDF_STAMP_LEN)];
    let end = body.iter().position(|&b| b == b')')?;
    let text = &body[..end];
    text.iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        .then(|| std::str::from_utf8(text).ok())
        .flatten()
}

/// Looks for a verifiable stamp. Images: the QR, bottom-right corner first (where the stamp
/// puts it), then the whole picture. PDFs: the Info-dictionary copy of the signed text.
pub fn recognise(bytes: &[u8]) -> Option<QrPayload> {
    let format = match sniff_evidence_type(bytes)? {
        "application/pdf" => return recognise_pdf(bytes),
        "image/jpeg" => ImageFormat::Jpeg,
        "image/png" => ImageFormat::Png,
        "image/webp" => ImageFormat::WebP,
        _ => return None,
    };
    let (w, h) = image::io::Reader::with_format(std::io::Cursor::new(bytes), format)
        .into_dimensions()
        .ok()?;
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        return None;
    }
    let img = image::load_from_memory_with_format(bytes, format)
        .ok()?
        .to_rgba8();
    let decoder = bardecoder::default_decoder();
    let scan = |img: &RgbaImage| {
        decoder
            .decode(img)
            .into_iter()
            .flatten()
            .find_map(|t| verify_qr(&t))
    };
    let (cw, ch) = (w * 2 / 5, h * 2 / 5);
    let corner = image::imageops::crop_imm(&img, w - cw, h - ch, cw, ch).to_image();
    scan(&corner).or_else(|| scan(&img))
}

/// Dark modules of the QR for `text` with a quiet zone, as a square grid.
fn qr_modules(text: &str) -> Result<(Vec<bool>, u32), StampError> {
    let code = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::L)
        .map_err(|e| StampError::Write(format!("QR: {e}")))?;
    let n = code.width() as u32;
    let total = n + 2 * QR_QUIET_MODULES;
    let colors = code.to_colors();
    let mut grid = vec![false; (total * total) as usize];
    for y in 0..n {
        for x in 0..n {
            if colors[(y * n + x) as usize] == Color::Dark {
                grid[((y + QR_QUIET_MODULES) * total + x + QR_QUIET_MODULES) as usize] = true;
            }
        }
    }
    Ok((grid, total))
}

fn render_qr(grid: &[bool], total: u32, module_px: u32) -> GrayImage {
    GrayImage::from_fn(total * module_px, total * module_px, |x, y| {
        let dark = grid[((y / module_px) * total + x / module_px) as usize];
        image::Luma([if dark { 0 } else { 255 }])
    })
}

/// Pixels per module so the code is ~`QR_SHARE` of the shorter side, never so small that a
/// module is under `QR_MIN_MODULE_PX` unless that would pass `QR_MAX_SHARE`.
fn qr_module_px(total: u32, short: u32) -> u32 {
    let want = (short as f32 * QR_SHARE / total as f32).round() as u32;
    let cap = (short as f32 * QR_MAX_SHARE / total as f32).floor() as u32;
    want.max(QR_MIN_MODULE_PX).min(cap).max(1)
}

// ---------- shared drawing ----------

fn font() -> Result<Font<'static>, StampError> {
    Font::try_from_bytes(FONT_REGULAR)
        .ok_or_else(|| StampError::Write("stamp font is unreadable".into()))
}

/// The faint centre mark, already at `MARK_ALPHA`: the logo scaled into a box of `MARK_SHARE` of
/// `short`, or, with no usable logo, the product name as large text.
fn centre_mark(spec: &StampSpec, short: u32, max_w: u32) -> Result<RgbaImage, StampError> {
    if let Some(logo) = spec
        .logo
        .as_deref()
        .and_then(|b| image::load_from_memory(b).ok())
    {
        let side = ((short as f32 * MARK_SHARE) as u32).max(1);
        let mut out = logo
            .resize(side, side, image::imageops::FilterType::Lanczos3)
            .to_rgba8();
        for p in out.pixels_mut() {
            p.0[3] = (p.0[3] as u32 * MARK_ALPHA / 255) as u8;
        }
        return Ok(out);
    }
    let font = font()?;
    let name = if spec.product_name.trim().is_empty() {
        DEFAULT_PRODUCT_NAME
    } else {
        spec.product_name.trim()
    };
    let target_w = ((short as f32 * MARK_SHARE * 1.5) as u32).min(max_w).max(8) as f32;
    let probe = Scale::uniform(100.0);
    let (pw, _) = text_size(probe, &font, name);
    let px = (100.0 * target_w / pw.max(1) as f32).clamp(8.0, short as f32 / 4.0);
    let scale = Scale::uniform(px);
    let (tw, th) = text_size(scale, &font, name);
    let pad = (px * 0.2) as i32;
    let mut layer = RgbaImage::new((tw + 2 * pad).max(1) as u32, (th + 2 * pad).max(1) as u32);
    draw_text_mut(
        &mut layer,
        Rgba([0, 0, 0, MARK_ALPHA as u8]),
        pad,
        pad,
        scale,
        &font,
        name,
    );
    Ok(layer)
}

/// `layer` over `img` at (x, y); each layer pixel's alpha is its opacity.
fn overlay(img: &mut RgbaImage, layer: &RgbaImage, x: i64, y: i64) {
    for (lx, ly, p) in layer.enumerate_pixels() {
        let (dx, dy) = (x + lx as i64, y + ly as i64);
        if dx < 0 || dy < 0 || dx >= img.width() as i64 || dy >= img.height() as i64 {
            continue;
        }
        let a = p.0[3] as u32;
        if a == 0 {
            continue;
        }
        let d = img.get_pixel_mut(dx as u32, dy as u32);
        for c in 0..3 {
            d.0[c] = ((d.0[c] as u32 * (255 - a) + p.0[c] as u32 * a) / 255) as u8;
        }
    }
}

// ---------- images ----------

/// Stamps `bytes` (JPEG, PNG, WebP or PDF, sniffed from the content) and returns the new file in
/// the same format.
pub fn stamp(bytes: &[u8], spec: &StampSpec) -> Result<Vec<u8>, StampError> {
    match sniff_evidence_type(bytes) {
        Some("application/pdf") => stamp_pdf(bytes, spec),
        Some("image/jpeg") => stamp_image(bytes, ImageFormat::Jpeg, spec),
        Some("image/png") => stamp_image(bytes, ImageFormat::Png, spec),
        Some("image/webp") => stamp_image(bytes, ImageFormat::WebP, spec),
        _ => Err(StampError::Unsupported),
    }
}

fn stamp_image(bytes: &[u8], format: ImageFormat, spec: &StampSpec) -> Result<Vec<u8>, StampError> {
    let read = |e: image::ImageError| StampError::Read(e.to_string());
    let (w, h) = image::io::Reader::with_format(std::io::Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(read)?;
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err(StampError::Read("image dimensions out of range".into()));
    }
    let decoded = image::load_from_memory_with_format(bytes, format).map_err(read)?;
    let has_alpha = decoded.color().has_alpha();
    let mut img = decoded.to_rgba8();
    let short = w.min(h);

    let mark = centre_mark(spec, short, w * 4 / 5)?;
    overlay(
        &mut img,
        &mark,
        (w as i64 - mark.width() as i64) / 2,
        (h as i64 - mark.height() as i64) / 2,
    );

    // Footer strip along the bottom edge; the text shrinks to fit the width.
    let font = font()?;
    let mut px = (short as f32 / 60.0).clamp(10.0, 28.0);
    let pad = |px: f32| (px * 0.5) as i32;
    while px > 6.0 && text_size(Scale::uniform(px), &font, &spec.footer).0 > w as i32 - 2 * pad(px)
    {
        px -= 1.0;
    }
    let strip_h = ((px * 2.0) as u32).min(h);
    let strip_top = h - strip_h;
    for y in strip_top..h {
        for x in 0..w {
            let d = img.get_pixel_mut(x, y);
            for c in 0..3 {
                d.0[c] = ((d.0[c] as u32 * (255 - STRIP_ALPHA) + 255 * STRIP_ALPHA) / 255) as u8;
            }
        }
    }
    draw_text_mut(
        &mut img,
        Rgba([30, 30, 30, 255]),
        pad(px),
        strip_top as i32 + (strip_h as f32 - px) as i32 / 2,
        Scale::uniform(px),
        &font,
        &spec.footer,
    );

    // Signed QR above the strip, bottom-right.
    let (grid, total) = qr_modules(&spec.qr_text)?;
    let qr = render_qr(&grid, total, qr_module_px(total, short));
    let margin = (short / 100).max(4) as i64;
    let qr_rgba = DynamicImage::ImageLuma8(qr).to_rgba8();
    overlay(
        &mut img,
        &qr_rgba,
        w as i64 - qr_rgba.width() as i64 - margin,
        strip_top as i64 - qr_rgba.height() as i64 - margin,
    );

    let mut out = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut out);
    let write = |e: image::ImageError| StampError::Write(e.to_string());
    match format {
        ImageFormat::Jpeg => {
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, JPEG_QUALITY)
                .encode_image(&DynamicImage::ImageRgba8(img).to_rgb8())
                .map_err(write)?
        }
        ImageFormat::Png if !has_alpha => DynamicImage::ImageRgba8(img)
            .to_rgb8()
            .write_to(&mut cursor, ImageFormat::Png)
            .map_err(write)?,
        _ => img.write_to(&mut cursor, format).map_err(write)?,
    }
    Ok(out)
}

// ---------- PDFs ----------

/// Escapes for a PDF literal string. Helvetica is WinAnsi, which matches Latin-1 above 0xA0;
/// anything beyond becomes `?`.
fn pdf_escape(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '(' | ')' | '\\' => {
                out.push(b'\\');
                out.push(c as u8);
            }
            c if c.is_ascii() && !c.is_ascii_control() => out.push(c as u8),
            c if (0xA0..=0xFF).contains(&(c as u32)) => out.push(c as u32 as u8),
            _ => out.push(b'?'),
        }
    }
    out
}

/// A page attribute, taken from the page or the nearest ancestor that sets it.
fn inherited(doc: &Document, page_id: ObjectId, key: &[u8]) -> Option<Object> {
    let mut id = page_id;
    for _ in 0..32 {
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(v) = dict.get(key) {
            return doc.dereference(v).ok().map(|(_, o)| o.clone());
        }
        id = dict.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

fn number(o: &Object) -> Option<f32> {
    match o {
        Object::Integer(i) => Some(*i as f32),
        Object::Real(r) => Some(*r),
        _ => None,
    }
}

/// (left, bottom, width, height) of the page's MediaBox; US Letter when it has none.
fn page_box(doc: &Document, page_id: ObjectId) -> (f32, f32, f32, f32) {
    let parsed = inherited(doc, page_id, b"MediaBox")
        .and_then(|o| o.as_array().ok().cloned())
        .filter(|a| a.len() == 4)
        .and_then(|a| {
            let n: Vec<f32> = a
                .iter()
                .map(|o| doc.dereference(o).ok().and_then(|(_, o)| number(o)))
                .collect::<Option<_>>()?;
            Some((
                n[0].min(n[2]),
                n[1].min(n[3]),
                (n[2] - n[0]).abs(),
                (n[3] - n[1]).abs(),
            ))
        });
    parsed.unwrap_or((0.0, 0.0, 612.0, 792.0))
}

fn image_stream(w: u32, h: u32, space: &str, data: Vec<u8>) -> Stream {
    let mut s = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => w as i64,
            "Height" => h as i64,
            "ColorSpace" => space,
            "BitsPerComponent" => 8,
        },
        data,
    );
    let _ = s.compress();
    s
}

/// An RGBA raster as an RGB image XObject with a soft mask for its alpha.
fn add_rgba_image(doc: &mut Document, img: &RgbaImage) -> ObjectId {
    let (w, h) = img.dimensions();
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    let mut alpha = Vec::with_capacity((w * h) as usize);
    for p in img.pixels() {
        rgb.extend_from_slice(&p.0[..3]);
        alpha.push(p.0[3]);
    }
    let mask = doc.add_object(image_stream(w, h, "DeviceGray", alpha));
    let mut s = image_stream(w, h, "DeviceRGB", rgb);
    s.dict.set("SMask", Object::Reference(mask));
    doc.add_object(s)
}

/// The resource sub-dictionary `key`, copied so the page can add to it without touching one
/// shared with other pages.
fn sub_dict(doc: &Document, resources: &Dictionary, key: &[u8]) -> Dictionary {
    match resources.get(key).and_then(|o| doc.dereference(o)) {
        Ok((_, Object::Dictionary(d))) => d.clone(),
        _ => Dictionary::new(),
    }
}

fn stamp_pdf(bytes: &[u8], spec: &StampSpec) -> Result<Vec<u8>, StampError> {
    let mut doc = Document::load_mem(bytes).map_err(|e| StampError::Read(e.to_string()))?;
    if doc.is_encrypted() {
        return Err(StampError::Read("PDF is encrypted".into()));
    }
    let pages: Vec<ObjectId> = doc.page_iter().collect();
    if pages.is_empty() {
        return Err(StampError::Read("PDF has no pages".into()));
    }

    let mark = centre_mark(spec, PDF_MARK_RASTER, PDF_MARK_RASTER * 4 / 5)?;
    let mark_id = add_rgba_image(&mut doc, &mark);
    let (grid, total) = qr_modules(&spec.qr_text)?;
    let qr = render_qr(&grid, total, PDF_QR_MODULE_PX);
    let qr_id = {
        let mut s = image_stream(qr.width(), qr.height(), "DeviceGray", qr.into_raw());
        s.dict.set("Interpolate", Object::Boolean(false));
        doc.add_object(s)
    };
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let gs_id = doc.add_object(dictionary! {
        "Type" => "ExtGState",
        "ca" => Object::Real(STRIP_ALPHA as f32 / 255.0),
        "CA" => Object::Real(STRIP_ALPHA as f32 / 255.0),
    });
    // q/Q around the original content, so whatever transform or colour it leaves behind
    // cannot move or hide the stamp.
    let open_id = doc.add_object(Stream::new(Dictionary::new(), b"q".to_vec()));
    let footer = pdf_escape(&spec.footer);

    for page_id in pages {
        let (left, bottom, width, height) = page_box(&doc, page_id);
        let short = width.min(height);
        let size = ((width - 2.0 * PDF_MARGIN_PT).max(1.0) / (footer.len() as f32 * PDF_CHAR_EM))
            .clamp(3.0, PDF_MAX_FONT_PT);
        let strip_h = size * 2.0;

        let mark_w = mark.width() as f32 / PDF_MARK_RASTER as f32 * short;
        let mark_h = mark_w * mark.height() as f32 / mark.width() as f32;
        let qr_side = qr_module_px(total, short.round() as u32) as f32 * total as f32;
        let qr_side = if qr_side < short * 0.05 {
            short * QR_SHARE
        } else {
            qr_side
        };

        let mut content = format!(
            "Q q q {mark_w:.2} 0 0 {mark_h:.2} {:.2} {:.2} cm /{PDF_MARK_NAME} Do Q \
             q {qr_side:.2} 0 0 {qr_side:.2} {:.2} {:.2} cm /{PDF_QR_NAME} Do Q \
             q /{PDF_GS_NAME} gs 1 1 1 rg {left:.2} {bottom:.2} {width:.2} {strip_h:.2} re f Q \
             q BT /{PDF_FONT_NAME} {size:.2} Tf 0.12 0.12 0.12 rg {:.2} {:.2} Td (",
            left + (width - mark_w) / 2.0,
            bottom + (height - mark_h) / 2.0,
            left + width - qr_side - PDF_MARGIN_PT,
            bottom + strip_h + PDF_MARGIN_PT,
            left + PDF_MARGIN_PT,
            bottom + size * 0.6,
        )
        .into_bytes();
        content.extend_from_slice(&footer);
        content.extend_from_slice(b") Tj ET Q Q");
        let stamp_id = doc.add_object(Stream::new(Dictionary::new(), content));

        // Own resources dict: the page may inherit its fonts from an ancestor.
        let mut resources = match inherited(&doc, page_id, b"Resources") {
            Some(Object::Dictionary(d)) => d,
            _ => Dictionary::new(),
        };
        let mut fonts = sub_dict(&doc, &resources, b"Font");
        fonts.set(PDF_FONT_NAME, Object::Reference(font_id));
        let mut xobjects = sub_dict(&doc, &resources, b"XObject");
        xobjects.set(PDF_MARK_NAME, Object::Reference(mark_id));
        xobjects.set(PDF_QR_NAME, Object::Reference(qr_id));
        let mut states = sub_dict(&doc, &resources, b"ExtGState");
        states.set(PDF_GS_NAME, Object::Reference(gs_id));
        resources.set("Font", Object::Dictionary(fonts));
        resources.set("XObject", Object::Dictionary(xobjects));
        resources.set("ExtGState", Object::Dictionary(states));

        let mut contents: Vec<Object> = vec![Object::Reference(open_id)];
        match doc.get_dictionary(page_id).and_then(|p| p.get(b"Contents")) {
            Ok(Object::Reference(id)) => match doc.get_object(*id) {
                Ok(Object::Array(a)) => contents.extend(a.iter().cloned()),
                _ => contents.push(Object::Reference(*id)),
            },
            Ok(Object::Array(a)) => contents.extend(a.iter().cloned()),
            _ => {}
        }
        contents.push(Object::Reference(stamp_id));

        let page = doc
            .get_object_mut(page_id)
            .and_then(Object::as_dict_mut)
            .map_err(|e| StampError::Read(e.to_string()))?;
        page.set("Resources", Object::Dictionary(resources));
        page.set("Contents", Object::Array(contents));
    }

    // Same signed text as the QR, so a copy that is re-saved or text-extracted still names its
    // issuer. Set before saving: it is part of the bytes `watermark_hash` covers.
    let stamp_text = Object::string_literal(spec.qr_text.as_bytes().to_vec());
    let info_id = match doc.trailer.get(b"Info") {
        Ok(Object::Reference(id)) if doc.get_dictionary(*id).is_ok() => Some(*id),
        _ => None,
    };
    match info_id {
        Some(id) => {
            if let Ok(d) = doc.get_object_mut(id).and_then(Object::as_dict_mut) {
                d.set(PDF_STAMP_KEY, stamp_text);
            }
        }
        None => {
            let mut d = match doc.trailer.get(b"Info") {
                Ok(Object::Dictionary(d)) => d.clone(),
                _ => Dictionary::new(),
            };
            d.set(PDF_STAMP_KEY, stamp_text);
            let id = doc.add_object(d);
            doc.trailer.set("Info", Object::Reference(id));
        }
    }

    let mut out = Vec::new();
    doc.save_to(&mut out)
        .map_err(|e| StampError::Write(e.to_string()))?;
    Ok(out)
}

// ---------- keys ----------

/// The key that signs the QR: the Host operator key when configured, else the evidence service
/// key.
fn signer_keys() -> Option<Keys> {
    operator_keys().or_else(|| service_keys().ok().cloned())
}

fn operator_keys() -> Option<Keys> {
    // `host_operator_keys` warns on every call when unset; unset is normal here.
    let set = std::env::var("HOST_OPERATOR_NSEC").is_ok_and(|v| !v.trim().is_empty());
    set.then(crate::components::services::nostr_keys::host_operator_keys)
        .flatten()
}

/// Whether `pubkey_hex` is a key this instance signs stamps with (or could have).
pub fn is_this_instance(pubkey_hex: &str) -> bool {
    [operator_keys(), service_keys().ok().cloned()]
        .into_iter()
        .flatten()
        .any(|k| k.public_key().to_hex() == pubkey_hex)
}

// ---------- on approval ----------

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// `watermark_hash`: SHA-256 of the two stamped plaintext hashes as lowercase hex, affidavit
/// first, no separator.
pub fn combined_hash(affidavit_sha256: &str, id_card_sha256: &str) -> String {
    sha256_hex(format!("{affidavit_sha256}{id_card_sha256}").as_bytes())
}

enum Outcome {
    Issued,
    /// Nothing to do: a pre-encryption submission, or one already stamped.
    Skipped,
}

type Source = (
    Option<String>,
    Option<String>,
    Option<Vec<u8>>,
    Option<i16>,
    Option<String>,
    Option<String>,
    bool,
);

/// Stamps and re-encrypts the approved submission's affidavit and ID card for the lawyer, and
/// re-arms the badge so the new `x` publishes. Best-effort: a failure is logged and audited and
/// the approval stands. Approving the submission again retries it.
pub async fn issue_on_approval(pool: &PgPool, user_id: i32, npub: &str, submission_id: i64) {
    match issue(pool, user_id, npub, submission_id).await {
        Ok(Outcome::Issued) => info!(submission_id, "[watermark] watermarked copy issued"),
        Ok(Outcome::Skipped) => {}
        Err(reason) => {
            error!(submission_id, user_id, %reason, "[watermark] stamping failed");
            log_event(
                pool,
                LogEventParams {
                    category: "other",
                    event_type: "lawyer.watermark_failed",
                    severity: "error",
                    actor_user_id: Some(user_id),
                    actor_npub: Some(npub),
                    actor_role: Some("lawyer"),
                    message: "Watermarked copy could not be produced",
                    details: Some(serde_json::json!({ "submission_id": submission_id })),
                },
            )
            .await;
        }
    }
}

/// A `data:` URL's decoded bytes.
fn data_url_bytes(url: &str) -> Option<Vec<u8>> {
    use base64::engine::general_purpose::STANDARD;
    let (_, payload) = url.trim().strip_prefix("data:")?.split_once(";base64,")?;
    STANDARD.decode(payload).ok()
}

/// The logo to stamp. A Host's icon is a shape on a clear canvas, which would vanish on a white
/// page, so it is stamped drawn on its light-mode tile, in the colour chosen for light mode.
fn stamp_logo(
    logo_data_url: Option<&str>,
    kind: &str,
    bg_token: Option<&str>,
    ink_token: Option<&str>,
    colors: &BrandColors,
) -> Option<Vec<u8>> {
    let bytes = data_url_bytes(logo_data_url?)?;
    let (_, bytes) = display_logo(
        kind,
        "image/png".into(),
        bytes,
        bg_token,
        ink_token,
        colors,
        ThemeMode::Light,
    );
    Some(bytes)
}

async fn issue(
    pool: &PgPool,
    user_id: i32,
    npub: &str,
    submission_id: i64,
) -> Result<Outcome, String> {
    let row: Option<Source> = sqlx::query_as(
        "SELECT affidavit_key, id_card_key, wrapped_file_key, key_version, manifest_event_id,
                reviewed_hash, watermark_hash IS NOT NULL
           FROM affidavit_screening_submissions
          WHERE id = $1 AND lawyer_id = $2 AND status = 'approved'",
    )
    .bind(submission_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("loading submission: {e}"))?;
    let Some((
        Some(affidavit_key),
        Some(id_card_key),
        Some(wrapped),
        Some(version),
        Some(binding),
        Some(reviewed_hash),
        false,
    )) = row
    else {
        return Ok(Outcome::Skipped);
    };

    #[allow(clippy::type_complexity)]
    let branding: Option<(
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT product_name, logo_data_url, logo_kind, accent_color, sidebar_color,
                highlight_color, icon_tile_bg, icon_tile_ink, icon_ink_light, icon_ink_dark
         FROM host_branding WHERE id = 1",
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("loading branding: {e}"))?;
    let (name, logo, logo_kind, accent, sidebar, highlight, tile_bg, tile_ink, ink_light, ink_dark) =
        branding.unwrap_or_default();
    let colors = BrandColors {
        accent: accent.as_deref(),
        sidebar: sidebar.as_deref(),
        highlight: highlight.as_deref(),
    };
    let product_name = name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PRODUCT_NAME.to_string());

    let date = chrono::Utc::now().date_naive();
    let signer = signer_keys().ok_or("no signing key is configured")?;
    let lawyer_hex = PublicKey::parse(npub)
        .map_err(|e| format!("lawyer key: {e}"))?
        .to_hex();
    let qr_text = sign_qr(
        &signer,
        &QrPayload {
            k: signer.public_key().to_hex(),
            l: lawyer_hex,
            s: submission_id,
            d: date.format("%Y-%m-%d").to_string(),
            r: reviewed_hash.clone(),
        },
    )
    .map_err(|e| e.to_string())?;
    let spec = std::sync::Arc::new(StampSpec {
        footer: footer_text(&product_name, date, &reviewed_hash),
        logo: stamp_logo(
            logo.as_deref(),
            &logo_kind,
            tile_bg.as_deref(),
            tile_ink_token(
                tile_ink.as_deref(),
                ink_light.as_deref(),
                ink_dark.as_deref(),
            ),
            &colors,
        ),
        product_name,
        qr_text,
    });

    let mut stamped = Vec::with_capacity(2);
    for (kind, key) in [("affidavit", affidavit_key), ("id_card", id_card_key)] {
        let plain = read_evidence(submission_id, &key, &wrapped, version, &binding)
            .await
            .map_err(|e| format!("reading {kind}: {e}"))?;
        let spec = spec.clone();
        let bytes = tokio::task::spawn_blocking(move || stamp(&plain, &spec))
            .await
            .map_err(|e| format!("stamping {kind}: {e}"))?
            .map_err(|e| format!("stamping {kind}: {e}"))?;
        stamped.push((kind, bytes));
    }

    let file_key = generate_file_key();
    let mut object_keys = Vec::with_capacity(2);
    let mut files = Vec::with_capacity(2);
    for (kind, bytes) in &stamped {
        let sealed = encrypt_object(&file_key, bytes).map_err(|e| format!("encrypting: {e}"))?;
        let key = format!(
            "identity-uploads/{user_id}/watermarked/{}.bin",
            uuid::Uuid::new_v4()
        );
        identity_store::put(&key, sealed)
            .await
            .map_err(|e| format!("uploading {kind}: {e}"))?;
        object_keys.push(key);
        files.push(serde_json::json!({
            "kind": kind,
            "mime": sniff_evidence_type(bytes).unwrap_or("application/octet-stream"),
            "sha256": sha256_hex(bytes),
        }));
    }
    let hash = combined_hash(&sha256_hex(&stamped[0].1), &sha256_hex(&stamped[1].1));
    let (wrapped_key, key_version) =
        wrap_for_storage(&file_key, &binding).map_err(|e| format!("wrapping key: {e}"))?;

    // `watermark_hash IS NULL` keeps a concurrent double approval from stamping twice; the
    // loser's objects are orphaned ciphertext under a key nobody holds.
    let done = sqlx::query(
        "UPDATE affidavit_screening_submissions
            SET watermark_hash = $2, watermark_file_key = $3, watermark_key_version = $4,
                watermark_affidavit_key = $5, watermark_id_card_key = $6, watermark_files = $7
          WHERE id = $1 AND watermark_hash IS NULL",
    )
    .bind(submission_id)
    .bind(&hash)
    .bind(&wrapped_key)
    .bind(key_version)
    .bind(&object_keys[0])
    .bind(&object_keys[1])
    .bind(serde_json::Value::Array(files))
    .execute(pool)
    .await
    .map_err(|e| format!("storing watermark: {e}"))?;
    if done.rows_affected() == 0 {
        return Ok(Outcome::Skipped);
    }

    // The badge's `x` tag is now the watermark hash. Same re-arm as a renewal, minus its 24-hour
    // throttle: this is a content change, not a refreshed expiry.
    sqlx::query(
        "UPDATE account_badges SET nostr_delivery_status = 'pending',
                nostr_delivery_attempts = 0, nostr_next_attempt_at = now()
          WHERE npub = $1 AND badge_type = 'lawyer' AND revoked_at IS NULL
            AND nostr_delivery_status IN ('delivered', 'failed')",
    )
    .bind(npub)
    .execute(pool)
    .await
    .map_err(|e| format!("re-arming badge: {e}"))?;
    Ok(Outcome::Issued)
}

/// The lawyer's bech32 key for a hex pubkey, for matching a QR to a local account.
pub fn npub_of(pubkey_hex: &str) -> Option<String> {
    PublicKey::from_hex(pubkey_hex).ok()?.to_bech32().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::RgbImage;

    fn payload(keys: &Keys) -> QrPayload {
        QrPayload {
            k: keys.public_key().to_hex(),
            l: Keys::generate().public_key().to_hex(),
            s: 7,
            d: "2026-10-09".into(),
            r: "ab".repeat(32),
        }
    }

    fn spec(keys: &Keys, logo: Option<Vec<u8>>) -> StampSpec {
        StampSpec {
            product_name: "MoreInLaw".into(),
            logo,
            footer: footer_text(
                "MoreInLaw",
                NaiveDate::from_ymd_opt(2026, 10, 9).unwrap(),
                &"ab".repeat(32),
            ),
            qr_text: sign_qr(keys, &payload(keys)).unwrap(),
        }
    }

    /// A pale, paper-like page: the stamp is meant for scans of documents.
    fn gradient(w: u32, h: u32) -> DynamicImage {
        DynamicImage::ImageRgb8(RgbImage::from_fn(w, h, |x, y| {
            image::Rgb([200 + (x % 40) as u8, 200 + (y % 40) as u8, 190])
        }))
    }

    fn encode(img: &DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut out = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut out), format)
            .unwrap();
        out
    }

    fn logo_png() -> Vec<u8> {
        let img = RgbaImage::from_fn(60, 40, |_, _| Rgba([200, 0, 0, 255]));
        encode(&DynamicImage::ImageRgba8(img), ImageFormat::Png)
    }

    #[test]
    fn an_icon_is_stamped_drawn_on_its_tile_not_raw() {
        use base64::engine::general_purpose::STANDARD;
        let transparent_white = encode(
            &DynamicImage::ImageRgba8(RgbaImage::from_fn(40, 40, |x, y| {
                let inside = (10..30).contains(&x) && (10..30).contains(&y);
                Rgba([255, 255, 255, if inside { 255 } else { 0 }])
            })),
            ImageFormat::Png,
        );
        let url = format!(
            "data:image/png;base64,{}",
            STANDARD.encode(&transparent_white)
        );
        let colors = BrandColors {
            accent: Some("#1f6f78"),
            sidebar: None,
            highlight: None,
        };

        let raw = stamp_logo(Some(&url), "image", None, None, &colors).unwrap();
        assert_eq!(raw, transparent_white);

        let drawn = stamp_logo(Some(&url), "icon", None, None, &colors).unwrap();
        let px = image::load_from_memory(&drawn).unwrap().to_rgba8();
        assert_eq!(px.get_pixel(1, 1).0, [0x1f, 0x6f, 0x78, 255]);
        assert!(stamp_logo(None, "icon", None, None, &colors).is_none());

        // The stamp uses the ink the Host chose for light mode, not only white or black.
        let chosen =
            stamp_logo(Some(&url), "icon", Some("white"), Some("accent"), &colors).unwrap();
        let px = image::load_from_memory(&chosen).unwrap().to_rgba8();
        assert_eq!(px.get_pixel(1, 1).0, [255, 255, 255, 255]);
        assert_eq!(px.get_pixel(256, 256).0, [0x1f, 0x6f, 0x78, 255]);
    }

    #[test]
    fn footer_has_the_agreed_shape() {
        let d = NaiveDate::from_ymd_opt(2026, 10, 9).unwrap();
        assert_eq!(
            footer_text(" MoreInLaw ", d, &format!("abcdef01{}", "0".repeat(56))),
            "Verified by MoreInLaw \u{b7} 2026-10-09 \u{b7} ref abcd-ef01"
        );
    }

    #[test]
    fn combined_hash_is_sha256_of_concatenated_hex() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        assert_eq!(
            combined_hash(&a, &b),
            sha256_hex(format!("{a}{b}").as_bytes())
        );
        assert_ne!(combined_hash(&a, &b), combined_hash(&b, &a));
    }

    #[test]
    fn qr_payload_signs_verifies_and_rejects_tampering() {
        let keys = Keys::generate();
        let p = payload(&keys);
        let text = sign_qr(&keys, &p).unwrap();
        assert!(text.starts_with("MIL1."));
        assert_eq!(verify_qr(&text), Some(p.clone()));

        let parts: Vec<&str> = text.split('.').collect();
        // Altered payload, same signature.
        let other = QrPayload { s: 8, ..p.clone() };
        let forged = format!(
            "MIL1.{}.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&other).unwrap()),
            parts[2]
        );
        assert_eq!(verify_qr(&forged), None);
        // Claiming another signer's key.
        let stranger = Keys::generate();
        let spoofed = QrPayload {
            k: stranger.public_key().to_hex(),
            ..p.clone()
        };
        let bytes = serde_json::to_vec(&spoofed).unwrap();
        let spoofed_text = format!("MIL1.{}.{}", URL_SAFE_NO_PAD.encode(bytes), parts[2]);
        assert_eq!(verify_qr(&spoofed_text), None);
        for bad in ["", "MIL1", "MIL2.a.b", "MIL1.a.b", &format!("{text}.x")] {
            assert_eq!(verify_qr(bad), None, "{bad}");
        }
    }

    #[test]
    fn stamped_images_differ_decode_and_carry_a_valid_qr() {
        let keys = Keys::generate();
        let s = spec(&keys, None);
        for (format, mime) in [
            (ImageFormat::Jpeg, "image/jpeg"),
            (ImageFormat::Png, "image/png"),
            (ImageFormat::WebP, "image/webp"),
        ] {
            let original = encode(&gradient(1200, 1600), format);
            let stamped = stamp(&original, &s).unwrap();
            assert_ne!(stamped, original, "{mime}");
            assert_eq!(sniff_evidence_type(&stamped), Some(mime));
            let back = image::load_from_memory(&stamped).unwrap();
            assert_eq!((back.width(), back.height()), (1200, 1600));
            let found = recognise(&stamped).unwrap_or_else(|| panic!("no QR in {mime}"));
            assert_eq!(found.k, keys.public_key().to_hex());
            assert_eq!(found.s, 7);
        }
    }

    #[test]
    fn unstamped_and_foreign_images_are_not_recognised() {
        assert_eq!(
            recognise(&encode(&gradient(600, 800), ImageFormat::Png)),
            None
        );
        assert_eq!(recognise(b"%PDF-1.4"), None);
    }

    #[test]
    fn logo_is_used_and_falls_back_to_the_name() {
        let keys = Keys::generate();
        let original = encode(&gradient(800, 1000), ImageFormat::Png);
        let with_logo = stamp(&original, &spec(&keys, Some(logo_png()))).unwrap();
        let with_name = stamp(&original, &spec(&keys, None)).unwrap();
        let junk = stamp(&original, &spec(&keys, Some(b"not an image".to_vec()))).unwrap();
        let px = |b: &[u8]| image::load_from_memory(b).unwrap().to_rgb8();
        let base = px(&original);
        // Centre of the page differs from the original in both, and the two marks differ.
        assert_ne!(px(&with_logo).get_pixel(400, 500), base.get_pixel(400, 500));
        assert_ne!(px(&with_name), px(&with_logo));
        // An unreadable logo draws the name, like no logo (modulo the signature).
        assert_eq!(
            px(&junk).get_pixel(400, 500),
            px(&with_name).get_pixel(400, 500)
        );
        let mark = centre_mark(&spec(&keys, None), 800, 640).unwrap();
        assert!(mark.pixels().any(|p| p.0[3] > 0));
        assert!(mark.pixels().all(|p| p.0[3] as u32 <= MARK_ALPHA));
    }

    fn sample_pdf(pages: usize, inherit_resources: bool) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font = doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Courier",
        });
        let resources = dictionary! { "Font" => dictionary! { "F1" => font } };
        let mut kids = Vec::new();
        for n in 0..pages {
            let content = doc.add_object(Stream::new(
                Dictionary::new(),
                format!("BT /F1 12 Tf 72 700 Td (Page {n}) Tj ET").into_bytes(),
            ));
            let mut page = dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "Contents" => content,
            };
            if !inherit_resources {
                page.set("Resources", resources.clone());
            }
            kids.push(Object::Reference(doc.add_object(page)));
        }
        let mut pages_dict = dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => pages as i64,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        };
        if inherit_resources {
            pages_dict.set("Resources", resources);
        }
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn contains(hay: &[u8], needle: &[u8]) -> bool {
        hay.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn stamped_pdf_parses_and_every_page_carries_the_marks() {
        let keys = Keys::generate();
        for (inherit, logo) in [(false, None), (true, Some(logo_png()))] {
            let s = spec(&keys, logo);
            let original = sample_pdf(3, inherit);
            let stamped = stamp(&original, &s).unwrap();
            assert_ne!(stamped, original);
            assert_eq!(sniff_evidence_type(&stamped), Some("application/pdf"));

            let doc = Document::load_mem(&stamped).unwrap();
            let pages = doc.get_pages();
            assert_eq!(pages.len(), 3);
            let mut footer_tj = b"(".to_vec();
            footer_tj.extend(pdf_escape(&s.footer));
            footer_tj.extend(b") Tj");
            for (n, id) in pages {
                let content = doc.get_page_content(id);
                assert!(contains(&content, &footer_tj), "page {n} footer");
                assert!(contains(&content, b"/WMMark Do"), "page {n} mark");
                assert!(contains(&content, b"/WMQr Do"), "page {n} qr");
                assert!(contains(
                    &content,
                    format!("(Page {}) Tj", n - 1).as_bytes()
                ));
                let (res, _) = doc.get_page_resources(id).unwrap();
                let res = res.unwrap();
                let xo = res.get(b"XObject").unwrap().as_dict().unwrap();
                assert!(xo.has(b"WMMark") && xo.has(b"WMQr"), "page {n} xobjects");
                assert!(doc
                    .get_page_fonts(id)
                    .unwrap()
                    .contains_key(b"F1".as_slice()));
            }
        }
    }

    #[test]
    fn stamped_pdf_carries_a_verifiable_info_stamp() {
        let keys = Keys::generate();
        let s = spec(&keys, None);
        for inherit in [false, true] {
            let stamped = stamp(&sample_pdf(2, inherit), &s).unwrap();
            let got = recognise(&stamped).expect("stamp");
            assert_eq!(got.k, keys.public_key().to_string());
            assert_eq!((got.s, got.d.as_str()), (7, "2026-10-09"));
        }
    }

    #[test]
    fn tampered_or_missing_pdf_stamp_is_not_recognised() {
        let keys = Keys::generate();
        let s = spec(&keys, None);
        let original = sample_pdf(1, false);
        assert!(recognise(&original).is_none());
        assert!(recognise(b"%PDF-1.7 garbage").is_none());

        let mut tampered = spec(&keys, None);
        let mut parts: Vec<String> = s.qr_text.split('.').map(String::from).collect();
        let mut p = payload(&keys);
        p.s += 1;
        parts[1] = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&p).unwrap());
        tampered.qr_text = parts.join(".");
        assert!(recognise(&stamp(&original, &tampered).unwrap()).is_none());
    }

    #[test]
    fn pdf_text_is_escaped() {
        assert_eq!(
            pdf_escape("a(b)\\c\u{b7}\u{4e2d}"),
            b"a\\(b\\)\\\\c\xb7?".to_vec()
        );
    }

    #[test]
    fn rejects_other_files() {
        let s = spec(&Keys::generate(), None);
        assert!(matches!(stamp(b"hello", &s), Err(StampError::Unsupported)));
        assert!(matches!(
            stamp(b"%PDF-1.4 not really", &s),
            Err(StampError::Read(_))
        ));
    }
}
