//! Visual testing engine — screenshot regression, Figma design comparison, pixel diff.
//!
//! Three capabilities:
//! 1. **Visual regression** — capture screenshots, compare to baselines, detect drift
//! 2. **Figma comparison** — pull design specs from Figma API, compare to rendered DOM
//! 3. **HITL node matching** — auto-match Figma nodes to DOM elements, let users correct

use crate::browser::{BoundingBox, ComputedStyles, PageSnapshot, RenderedNode};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

// ═══════════════════════════════════════════════════════════════════════════
//  Pixel Diff Engine
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PixelDiffResult {
    pub total_pixels: u64,
    pub changed_pixels: u64,
    pub diff_percentage: f64,
    pub passed: bool,
    /// PNG bytes of the diff image (changed pixels highlighted in magenta).
    #[serde(skip)]
    pub diff_image: Vec<u8>,
    pub regions: Vec<DiffRegion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub pixel_count: u64,
}

#[derive(Debug, Clone)]
pub struct DiffConfig {
    /// Max allowed pixel difference percentage (0.0 - 100.0). Default: 0.1%
    pub threshold: f64,
    /// Per-channel tolerance (0-255). Accounts for anti-aliasing. Default: 3
    pub color_tolerance: u8,
    /// Ignore regions (e.g. timestamps, ads)
    pub ignore_regions: Vec<BoundingBox>,
}

impl Default for DiffConfig {
    fn default() -> Self {
        Self {
            threshold: 0.1,
            color_tolerance: 3,
            ignore_regions: Vec::new(),
        }
    }
}

/// Compare two PNG images pixel-by-pixel.
/// Returns a diff result with changed regions and an optional diff image.
pub fn pixel_diff(baseline: &[u8], current: &[u8], config: &DiffConfig) -> Result<PixelDiffResult, String> {
    let base_img = decode_png(baseline)?;
    let curr_img = decode_png(current)?;

    if base_img.width != curr_img.width || base_img.height != curr_img.height {
        return Err(format!(
            "image dimensions differ: baseline {}x{} vs current {}x{}",
            base_img.width, base_img.height, curr_img.width, curr_img.height
        ));
    }

    let w = base_img.width;
    let h = base_img.height;
    let total = (w as u64) * (h as u64);
    let mut changed: u64 = 0;
    let mut diff_pixels = vec![0u8; (w * h * 4) as usize];
    let tol = config.color_tolerance as i16;

    for y in 0..h {
        for x in 0..w {
            if is_in_ignore_region(x, y, &config.ignore_regions) {
                let idx = ((y * w + x) * 4) as usize;
                diff_pixels[idx] = 0;
                diff_pixels[idx + 1] = 0;
                diff_pixels[idx + 2] = 0;
                diff_pixels[idx + 3] = 80;
                continue;
            }

            let idx = ((y * w + x) * 4) as usize;
            let br = base_img.data[idx] as i16;
            let bg = base_img.data[idx + 1] as i16;
            let bb = base_img.data[idx + 2] as i16;
            let ba = base_img.data[idx + 3] as i16;

            let cr = curr_img.data[idx] as i16;
            let cg = curr_img.data[idx + 1] as i16;
            let cb = curr_img.data[idx + 2] as i16;
            let ca = curr_img.data[idx + 3] as i16;

            let dr = (br - cr).abs();
            let dg = (bg - cg).abs();
            let db = (bb - cb).abs();
            let da = (ba - ca).abs();

            if dr > tol || dg > tol || db > tol || da > tol {
                changed += 1;
                diff_pixels[idx] = 255;
                diff_pixels[idx + 1] = 0;
                diff_pixels[idx + 2] = 255;
                diff_pixels[idx + 3] = 255;
            } else {
                diff_pixels[idx] = (cr as u8) / 2;
                diff_pixels[idx + 1] = (cg as u8) / 2;
                diff_pixels[idx + 2] = (cb as u8) / 2;
                diff_pixels[idx + 3] = 180;
            }
        }
    }

    let diff_pct = if total > 0 { (changed as f64 / total as f64) * 100.0 } else { 0.0 };
    let regions = find_diff_regions(w, h, &diff_pixels);
    let diff_image = encode_png(w, h, &diff_pixels);

    Ok(PixelDiffResult {
        total_pixels: total,
        changed_pixels: changed,
        diff_percentage: diff_pct,
        passed: diff_pct <= config.threshold,
        diff_image,
        regions,
    })
}

fn is_in_ignore_region(x: u32, y: u32, regions: &[BoundingBox]) -> bool {
    let xf = x as f32;
    let yf = y as f32;
    regions.iter().any(|r| xf >= r.x && xf < r.x + r.width && yf >= r.y && yf < r.y + r.height)
}

fn find_diff_regions(w: u32, h: u32, diff_pixels: &[u8]) -> Vec<DiffRegion> {
    let mut visited = vec![false; (w * h) as usize];
    let mut regions = Vec::new();

    for y in 0..h {
        for x in 0..w {
            let idx = (y * w + x) as usize;
            if visited[idx] { continue; }
            let pidx = idx * 4;
            if diff_pixels[pidx] == 255 && diff_pixels[pidx + 1] == 0 && diff_pixels[pidx + 2] == 255 {
                let (region, count) = flood_fill_region(w, h, x, y, diff_pixels, &mut visited);
                if count > 4 {
                    regions.push(region);
                }
            }
        }
    }
    regions
}

fn flood_fill_region(
    w: u32, h: u32, start_x: u32, start_y: u32,
    diff_pixels: &[u8], visited: &mut [bool],
) -> (DiffRegion, u64) {
    let mut min_x = start_x;
    let mut max_x = start_x;
    let mut min_y = start_y;
    let mut max_y = start_y;
    let mut count: u64 = 0;
    let mut stack = vec![(start_x, start_y)];

    while let Some((x, y)) = stack.pop() {
        if x >= w || y >= h { continue; }
        let idx = (y * w + x) as usize;
        if visited[idx] { continue; }
        let pidx = idx * 4;
        if diff_pixels[pidx] != 255 || diff_pixels[pidx + 1] != 0 || diff_pixels[pidx + 2] != 255 {
            continue;
        }
        visited[idx] = true;
        count += 1;
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);

        if x > 0 { stack.push((x - 1, y)); }
        if y > 0 { stack.push((x, y - 1)); }
        stack.push((x + 1, y));
        stack.push((x, y + 1));
    }

    (DiffRegion {
        x: min_x,
        y: min_y,
        width: max_x - min_x + 1,
        height: max_y - min_y + 1,
        pixel_count: count,
    }, count)
}

// Minimal PNG decoder/encoder (supports 8-bit RGBA only)
struct RawImage {
    width: u32,
    height: u32,
    data: Vec<u8>,
}

fn decode_png(bytes: &[u8]) -> Result<RawImage, String> {
    if bytes.len() < 24 || &bytes[0..4] != b"\x89PNG" {
        return Err("not a valid PNG".into());
    }

    let mut pos = 8;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut compressed = Vec::new();

    while pos + 8 <= bytes.len() {
        let chunk_len = u32::from_be_bytes([bytes[pos], bytes[pos+1], bytes[pos+2], bytes[pos+3]]) as usize;
        let chunk_type = &bytes[pos+4..pos+8];
        let chunk_data = &bytes[pos+8..pos+8+chunk_len.min(bytes.len() - pos - 8)];

        match chunk_type {
            b"IHDR" if chunk_data.len() >= 13 => {
                width = u32::from_be_bytes([chunk_data[0], chunk_data[1], chunk_data[2], chunk_data[3]]);
                height = u32::from_be_bytes([chunk_data[4], chunk_data[5], chunk_data[6], chunk_data[7]]);
            }
            b"IDAT" => compressed.extend_from_slice(chunk_data),
            b"IEND" => break,
            _ => {}
        }
        pos += 12 + chunk_len;
    }

    if width == 0 || height == 0 {
        return Err("invalid PNG dimensions".into());
    }

    let decompressed = inflate_zlib(&compressed)?;
    let stride = (width * 4 + 1) as usize;
    let mut data = vec![0u8; (width * height * 4) as usize];

    for y in 0..height as usize {
        let row_start = y * stride + 1; // +1 to skip filter byte
        if row_start + (width as usize * 4) > decompressed.len() { break; }
        let dst_start = y * (width as usize * 4);
        data[dst_start..dst_start + width as usize * 4]
            .copy_from_slice(&decompressed[row_start..row_start + width as usize * 4]);
    }

    Ok(RawImage { width, height, data })
}

fn inflate_zlib(data: &[u8]) -> Result<Vec<u8>, String> {
    use flate2::read::ZlibDecoder;
    use std::io::Read;
    let mut decoder = ZlibDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).map_err(|e| format!("zlib decompress: {}", e))?;
    Ok(out)
}

fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    let mut raw = Vec::with_capacity((height as usize) * (width as usize * 4 + 1));
    for y in 0..height as usize {
        raw.push(0); // filter: None
        let start = y * (width as usize * 4);
        raw.extend_from_slice(&rgba[start..start + width as usize * 4]);
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    let _ = encoder.write_all(&raw);
    let compressed = encoder.finish().unwrap_or_default();

    let mut png = Vec::new();
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);

    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8);  // bit depth
    ihdr.push(6);  // color type: RGBA
    ihdr.extend_from_slice(&[0, 0, 0]);
    write_chunk(&mut png, b"IHDR", &ihdr);
    write_chunk(&mut png, b"IDAT", &compressed);
    write_chunk(&mut png, b"IEND", &[]);

    png
}

fn write_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc_input = Vec::with_capacity(4 + data.len());
    crc_input.extend_from_slice(chunk_type);
    crc_input.extend_from_slice(data);
    let crc = crc32(&crc_input);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFFFFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            if crc & 1 != 0 { crc = (crc >> 1) ^ 0xEDB88320; } else { crc >>= 1; }
        }
    }
    !crc
}

// ═══════════════════════════════════════════════════════════════════════════
//  Visual Regression
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualBaseline {
    pub url: String,
    pub viewport: String,
    pub captured_at: String,
    pub commit_hash: Option<String>,
    pub png_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualRegressionResult {
    pub url: String,
    pub viewport: String,
    pub baseline_exists: bool,
    pub diff: Option<PixelDiffResult>,
    pub status: VisualStatus,
    pub baseline_path: String,
    pub current_path: String,
    pub diff_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum VisualStatus {
    Pass,
    Fail,
    NewBaseline,
    BaselineMissing,
}

/// Run visual regression: capture current screenshot, compare to baseline.
pub fn run_visual_regression(
    project_root: &Path,
    url: &str,
    viewport: &str,
    current_png: &[u8],
    config: &DiffConfig,
) -> VisualRegressionResult {
    let baselines_dir = project_root.join(".wrkr").join("visual").join("baselines");
    let diffs_dir = project_root.join(".wrkr").join("visual").join("diffs");
    let current_dir = project_root.join(".wrkr").join("visual").join("current");

    let _ = std::fs::create_dir_all(&baselines_dir);
    let _ = std::fs::create_dir_all(&diffs_dir);
    let _ = std::fs::create_dir_all(&current_dir);

    let key = sanitize_filename(&format!("{}_{}", url, viewport));
    let baseline_path = baselines_dir.join(format!("{}.png", key));
    let current_path = current_dir.join(format!("{}.png", key));
    let diff_path = diffs_dir.join(format!("{}.png", key));

    let _ = std::fs::write(&current_path, current_png);

    if !baseline_path.exists() {
        let _ = std::fs::write(&baseline_path, current_png);
        return VisualRegressionResult {
            url: url.to_string(),
            viewport: viewport.to_string(),
            baseline_exists: false,
            diff: None,
            status: VisualStatus::NewBaseline,
            baseline_path: baseline_path.to_string_lossy().to_string(),
            current_path: current_path.to_string_lossy().to_string(),
            diff_path: diff_path.to_string_lossy().to_string(),
        };
    }

    let baseline_bytes = match std::fs::read(&baseline_path) {
        Ok(b) => b,
        Err(_) => return VisualRegressionResult {
            url: url.to_string(),
            viewport: viewport.to_string(),
            baseline_exists: false,
            diff: None,
            status: VisualStatus::BaselineMissing,
            baseline_path: baseline_path.to_string_lossy().to_string(),
            current_path: current_path.to_string_lossy().to_string(),
            diff_path: diff_path.to_string_lossy().to_string(),
        },
    };

    match pixel_diff(&baseline_bytes, current_png, config) {
        Ok(diff_result) => {
            if !diff_result.diff_image.is_empty() {
                let _ = std::fs::write(&diff_path, &diff_result.diff_image);
            }
            let status = if diff_result.passed { VisualStatus::Pass } else { VisualStatus::Fail };
            VisualRegressionResult {
                url: url.to_string(),
                viewport: viewport.to_string(),
                baseline_exists: true,
                diff: Some(diff_result),
                status,
                baseline_path: baseline_path.to_string_lossy().to_string(),
                current_path: current_path.to_string_lossy().to_string(),
                diff_path: diff_path.to_string_lossy().to_string(),
            }
        }
        Err(e) => {
            warn!(url = url, err = %e, "pixel diff failed");
            VisualRegressionResult {
                url: url.to_string(),
                viewport: viewport.to_string(),
                baseline_exists: true,
                diff: None,
                status: VisualStatus::Fail,
                baseline_path: baseline_path.to_string_lossy().to_string(),
                current_path: current_path.to_string_lossy().to_string(),
                diff_path: diff_path.to_string_lossy().to_string(),
            }
        }
    }
}

/// Accept the current screenshot as the new baseline.
pub fn update_baseline(project_root: &Path, url: &str, viewport: &str) -> Result<(), String> {
    let baselines_dir = project_root.join(".wrkr").join("visual").join("baselines");
    let current_dir = project_root.join(".wrkr").join("visual").join("current");
    let key = sanitize_filename(&format!("{}_{}", url, viewport));
    let current_path = current_dir.join(format!("{}.png", key));
    let baseline_path = baselines_dir.join(format!("{}.png", key));

    if !current_path.exists() {
        return Err("no current screenshot to promote".into());
    }
    std::fs::copy(&current_path, &baseline_path).map_err(|e| format!("copy failed: {}", e))?;
    info!(url = url, viewport = viewport, "baseline updated");
    Ok(())
}

fn sanitize_filename(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

// ═══════════════════════════════════════════════════════════════════════════
//  Figma Connector
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaConfig {
    pub token: String,
    pub file_key: String,
    /// Specific page/frame node IDs to compare (empty = all top-level frames)
    pub node_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaNode {
    pub id: String,
    pub name: String,
    pub node_type: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub children: Vec<FigmaNode>,
    pub styles: FigmaStyles,
    pub text_content: Option<String>,
    pub visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradientFill {
    pub gradient_type: String, // LINEAR, RADIAL, ANGULAR, DIAMOND
    pub stops: Vec<GradientStop>,
    pub handle_positions: Option<Vec<(f64, f64)>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradientStop {
    pub position: f64,
    pub color: String, // rgba(...)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaShadow {
    pub offset_x: f64,
    pub offset_y: f64,
    pub blur: f64,
    pub spread: f64,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaTransition {
    pub trigger: String,       // ON_CLICK, ON_HOVER, AFTER_TIMEOUT, etc.
    pub action_type: String,  // NAVIGATE, OVERLAY, SWAP, BACK, CLOSE, etc.
    pub transition_type: String, // DISSOLVE, SMART_ANIMATE, MOVE_IN, MOVE_OUT, PUSH, SLIDE_IN, SLIDE_OUT
    pub easing: String,       // LINEAR, EASE_IN, EASE_OUT, EASE_IN_AND_OUT, CUSTOM_BEZIER
    pub duration_ms: f64,
    pub custom_bezier: Option<(f64, f64, f64, f64)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct FigmaStyles {
    pub fill_color: Option<String>,
    pub stroke_color: Option<String>,
    pub stroke_weight: Option<f64>,
    pub stroke_dashes: Option<Vec<f64>>,
    pub gradient_fills: Option<Vec<GradientFill>>,
    pub font_family: Option<String>,
    pub font_size: Option<f32>,
    pub font_weight: Option<f32>,
    pub font_style: Option<String>,
    pub line_height: Option<f32>,
    pub letter_spacing: Option<f32>,
    pub word_spacing: Option<f64>,
    pub text_align: Option<String>,
    pub text_decoration: Option<String>,
    pub text_case: Option<String>,
    pub text_indent: Option<f64>,
    pub paragraph_spacing: Option<f64>,
    pub corner_radius: Option<f32>,
    pub border_top_width: Option<f64>,
    pub border_right_width: Option<f64>,
    pub border_bottom_width: Option<f64>,
    pub border_left_width: Option<f64>,
    pub corner_radius_tl: Option<f64>,
    pub corner_radius_tr: Option<f64>,
    pub corner_radius_br: Option<f64>,
    pub corner_radius_bl: Option<f64>,
    pub box_shadows: Option<Vec<FigmaShadow>>,
    pub inner_shadows: Option<Vec<FigmaShadow>>,
    pub blur_radius: Option<f64>,
    pub background_blur: Option<f64>,
    pub blend_mode: Option<String>,
    pub padding_top: Option<f32>,
    pub padding_right: Option<f32>,
    pub padding_bottom: Option<f32>,
    pub padding_left: Option<f32>,
    pub gap: Option<f32>,
    pub layout_mode: Option<String>,
    pub primary_axis_align: Option<String>,
    pub counter_axis_align: Option<String>,
    pub flex_wrap: Option<String>,
    pub flex_grow: Option<f64>,
    pub flex_shrink: Option<f64>,
    pub flex_basis: Option<String>,
    pub align_self: Option<String>,
    pub overflow: Option<String>,
    pub position: Option<String>,
    pub z_index: Option<i32>,
    pub min_width: Option<f64>,
    pub max_width: Option<f64>,
    pub min_height: Option<f64>,
    pub max_height: Option<f64>,
    pub aspect_ratio: Option<f64>,
    pub rotation: Option<f64>,
    pub opacity: Option<f32>,
    pub transitions: Option<Vec<FigmaTransition>>,
    pub effects: Vec<FigmaEffect>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaEffect {
    pub effect_type: String,
    pub color: Option<String>,
    pub offset_x: f32,
    pub offset_y: f32,
    pub radius: f32,
}

/// Fetch a Figma file's node tree via REST API.
pub async fn fetch_figma_nodes(config: &FigmaConfig) -> Result<Vec<FigmaNode>, String> {
    let client = reqwest::Client::new();

    let url = if config.node_ids.is_empty() {
        format!("https://api.figma.com/v1/files/{}", config.file_key)
    } else {
        format!(
            "https://api.figma.com/v1/files/{}?ids={}",
            config.file_key,
            config.node_ids.join(",")
        )
    };

    let resp = client
        .get(&url)
        .header("X-Figma-Token", &config.token)
        .send()
        .await
        .map_err(|e| format!("Figma API error: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Figma API {}: {}", status, body));
    }

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse error: {}", e))?;

    let document = &body["document"];
    let mut nodes = Vec::new();
    extract_figma_nodes(document, &mut nodes);

    info!(count = nodes.len(), "fetched Figma nodes");
    Ok(nodes)
}

fn extract_figma_nodes(value: &serde_json::Value, out: &mut Vec<FigmaNode>) {
    if let Some(obj) = value.as_object() {
        let node_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");

        if matches!(node_type, "FRAME" | "COMPONENT" | "INSTANCE" | "TEXT" | "RECTANGLE"
                   | "ELLIPSE" | "GROUP" | "SECTION" | "VECTOR") {
            let mut children = Vec::new();
            if let Some(kids) = obj.get("children").and_then(|v| v.as_array()) {
                for kid in kids {
                    extract_figma_nodes(kid, &mut children);
                }
            }

            let styles = parse_figma_styles(obj);
            let text_content = if node_type == "TEXT" {
                obj.get("characters").and_then(|v| v.as_str()).map(String::from)
            } else {
                None
            };

            let bbox = obj.get("absoluteBoundingBox");
            out.push(FigmaNode {
                id: obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                name: obj.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                node_type: node_type.to_string(),
                x: bbox.and_then(|b| b["x"].as_f64()).unwrap_or(0.0) as f32,
                y: bbox.and_then(|b| b["y"].as_f64()).unwrap_or(0.0) as f32,
                width: bbox.and_then(|b| b["width"].as_f64()).unwrap_or(0.0) as f32,
                height: bbox.and_then(|b| b["height"].as_f64()).unwrap_or(0.0) as f32,
                children,
                styles,
                text_content,
                visible: obj.get("visible").and_then(|v| v.as_bool()).unwrap_or(true),
            });
        }

        if let Some(kids) = obj.get("children").and_then(|v| v.as_array()) {
            if !matches!(node_type, "FRAME" | "COMPONENT" | "INSTANCE" | "GROUP") {
                for kid in kids {
                    extract_figma_nodes(kid, out);
                }
            }
        }
    }
}

fn parse_figma_styles(obj: &serde_json::Map<String, serde_json::Value>) -> FigmaStyles {
    let mut styles = FigmaStyles::default();

    if let Some(fills) = obj.get("fills").and_then(|v| v.as_array()) {
        if let Some(fill) = fills.first() {
            if fill["type"].as_str() == Some("SOLID") {
                styles.fill_color = Some(figma_color_to_rgb(&fill["color"]));
            }
        }
    }

    if let Some(strokes) = obj.get("strokes").and_then(|v| v.as_array()) {
        if let Some(stroke) = strokes.first() {
            if stroke["type"].as_str() == Some("SOLID") {
                styles.stroke_color = Some(figma_color_to_rgb(&stroke["color"]));
            }
        }
    }

    if let Some(style) = obj.get("style") {
        styles.font_family = style["fontFamily"].as_str().map(String::from);
        styles.font_size = style["fontSize"].as_f64().map(|v| v as f32);
        styles.font_weight = style["fontWeight"].as_f64().map(|v| v as f32);
        styles.line_height = style["lineHeightPx"].as_f64().map(|v| v as f32);
        styles.letter_spacing = style["letterSpacing"].as_f64().map(|v| v as f32);
        styles.text_align = style["textAlignHorizontal"].as_str().map(|s| s.to_lowercase());
    }

    styles.corner_radius = obj.get("cornerRadius").and_then(|v| v.as_f64()).map(|v| v as f32);
    styles.opacity = obj.get("opacity").and_then(|v| v.as_f64()).map(|v| v as f32);

    if let Some(mode) = obj.get("layoutMode").and_then(|v| v.as_str()) {
        styles.layout_mode = Some(mode.to_string());
        styles.primary_axis_align = obj.get("primaryAxisAlignItems").and_then(|v| v.as_str()).map(String::from);
        styles.counter_axis_align = obj.get("counterAxisAlignItems").and_then(|v| v.as_str()).map(String::from);
        styles.gap = obj.get("itemSpacing").and_then(|v| v.as_f64()).map(|v| v as f32);
        styles.padding_top = obj.get("paddingTop").and_then(|v| v.as_f64()).map(|v| v as f32);
        styles.padding_right = obj.get("paddingRight").and_then(|v| v.as_f64()).map(|v| v as f32);
        styles.padding_bottom = obj.get("paddingBottom").and_then(|v| v.as_f64()).map(|v| v as f32);
        styles.padding_left = obj.get("paddingLeft").and_then(|v| v.as_f64()).map(|v| v as f32);
    }

    if let Some(effects) = obj.get("effects").and_then(|v| v.as_array()) {
        for effect in effects {
            if let Some(etype) = effect["type"].as_str() {
                styles.effects.push(FigmaEffect {
                    effect_type: etype.to_string(),
                    color: effect.get("color").map(|c| figma_color_to_rgb(c)),
                    offset_x: effect["offset"]["x"].as_f64().unwrap_or(0.0) as f32,
                    offset_y: effect["offset"]["y"].as_f64().unwrap_or(0.0) as f32,
                    radius: effect["radius"].as_f64().unwrap_or(0.0) as f32,
                });
            }
        }
    }

    styles
}

fn figma_color_to_rgb(color: &serde_json::Value) -> String {
    let r = (color["r"].as_f64().unwrap_or(0.0) * 255.0).round() as u8;
    let g = (color["g"].as_f64().unwrap_or(0.0) * 255.0).round() as u8;
    let b = (color["b"].as_f64().unwrap_or(0.0) * 255.0).round() as u8;
    let a = color["a"].as_f64().unwrap_or(1.0);
    if (a - 1.0).abs() < 0.01 {
        format!("rgb({}, {}, {})", r, g, b)
    } else {
        format!("rgba({}, {}, {}, {:.2})", r, g, b, a)
    }
}

/// Export a Figma node as a PNG image via the Figma image export API.
pub async fn export_figma_node_png(
    token: &str,
    file_key: &str,
    node_id: &str,
    scale: f32,
) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::new();
    let url = format!(
        "https://api.figma.com/v1/images/{}?ids={}&scale={}&format=png",
        file_key, node_id, scale
    );
    let resp = client
        .get(&url)
        .header("X-Figma-Token", token)
        .send()
        .await
        .map_err(|e| format!("Figma image export error: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Figma image export failed: {}", resp.status()));
    }

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse error: {}", e))?;
    let image_url = body["images"][node_id]
        .as_str()
        .ok_or("no image URL in response")?;

    let img_resp = client.get(image_url).send().await.map_err(|e| format!("download error: {}", e))?;
    let bytes = img_resp.bytes().await.map_err(|e| format!("read error: {}", e))?;
    Ok(bytes.to_vec())
}

// ═══════════════════════════════════════════════════════════════════════════
//  Design-to-Code Comparison — match Figma nodes to DOM elements
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeMatch {
    pub figma_node_id: String,
    pub figma_node_name: String,
    pub dom_node_id: i64,
    pub dom_tag: String,
    pub dom_text: String,
    pub confidence: f64,
    pub match_method: MatchMethod,
    /// User-confirmed match (overrides auto-matching)
    pub confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MatchMethod {
    TextContent,
    StructuralPosition,
    ComponentName,
    BoundingBoxProximity,
    UserConfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Deviation {
    pub property: String,
    pub figma_value: String,
    pub actual_value: String,
    pub severity: DeviationSeverity,
    pub delta: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeviationSeverity {
    Critical,
    Major,
    Minor,
    Info,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignComparisonResult {
    pub total_figma_nodes: usize,
    pub matched_nodes: usize,
    pub unmatched_figma: Vec<String>,
    pub unmatched_dom: Vec<i64>,
    pub matches: Vec<MatchWithDeviations>,
    pub overall_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchWithDeviations {
    pub node_match: NodeMatch,
    pub deviations: Vec<Deviation>,
    pub compliance_score: f64,
}

/// Auto-match Figma nodes to DOM elements and compare their properties.
pub fn compare_design_to_code(
    figma_nodes: &[FigmaNode],
    snapshot: &PageSnapshot,
    stored_matches: &[NodeMatch],
) -> DesignComparisonResult {
    let dom_nodes = flatten_dom(&snapshot.dom);
    let mut matches = Vec::new();
    let mut used_dom_ids: Vec<i64> = Vec::new();
    let mut used_figma_ids: Vec<String> = Vec::new();

    // Phase 1: apply user-confirmed matches first
    for stored in stored_matches.iter().filter(|m| m.confirmed) {
        if let Some(figma) = find_figma_node(figma_nodes, &stored.figma_node_id) {
            if let Some(dom) = dom_nodes.iter().find(|d| d.node_id == stored.dom_node_id) {
                let deviations = compare_node_styles(figma, dom);
                let score = compliance_score(&deviations);
                matches.push(MatchWithDeviations {
                    node_match: stored.clone(),
                    deviations,
                    compliance_score: score,
                });
                used_dom_ids.push(dom.node_id);
                used_figma_ids.push(figma.id.clone());
            }
        }
    }

    // Phase 2: auto-match remaining by text content
    let flat_figma = flatten_figma(figma_nodes);
    for figma in &flat_figma {
        if used_figma_ids.contains(&figma.id) { continue; }

        if let Some(text) = &figma.text_content {
            if text.trim().is_empty() { continue; }
            let trimmed = text.trim();
            for dom in &dom_nodes {
                if used_dom_ids.contains(&dom.node_id) { continue; }
                let dom_text = dom.text_content.trim();
                if dom_text.is_empty() { continue; }

                if dom_text == trimmed || (dom_text.len() > 3 && trimmed.len() > 3
                    && (dom_text.contains(trimmed) || trimmed.contains(dom_text)))
                {
                    let deviations = compare_node_styles(figma, dom);
                    let score = compliance_score(&deviations);
                    matches.push(MatchWithDeviations {
                        node_match: NodeMatch {
                            figma_node_id: figma.id.clone(),
                            figma_node_name: figma.name.clone(),
                            dom_node_id: dom.node_id,
                            dom_tag: dom.tag.clone(),
                            dom_text: dom_text[..dom_text.len().min(100)].to_string(),
                            confidence: 0.9,
                            match_method: MatchMethod::TextContent,
                            confirmed: false,
                        },
                        deviations,
                        compliance_score: score,
                    });
                    used_dom_ids.push(dom.node_id);
                    used_figma_ids.push(figma.id.clone());
                    break;
                }
            }
        }
    }

    // Phase 3: match by component/layer name → tag/class/id
    for figma in &flat_figma {
        if used_figma_ids.contains(&figma.id) { continue; }
        let name_lower = figma.name.to_lowercase().replace([' ', '-', '_'], "");
        if name_lower.is_empty() { continue; }

        for dom in &dom_nodes {
            if used_dom_ids.contains(&dom.node_id) { continue; }

            let tag_match = dom.tag.to_lowercase().replace(['-', '_'], "") == name_lower;
            let class_match = dom.attributes.get("class")
                .map(|c| c.to_lowercase().replace([' ', '-', '_'], "").contains(&name_lower))
                .unwrap_or(false);
            let id_match = dom.attributes.get("id")
                .map(|i| i.to_lowercase().replace(['-', '_'], "") == name_lower)
                .unwrap_or(false);

            if tag_match || class_match || id_match {
                let deviations = compare_node_styles(figma, dom);
                let score = compliance_score(&deviations);
                matches.push(MatchWithDeviations {
                    node_match: NodeMatch {
                        figma_node_id: figma.id.clone(),
                        figma_node_name: figma.name.clone(),
                        dom_node_id: dom.node_id,
                        dom_tag: dom.tag.clone(),
                        dom_text: dom.text_content[..dom.text_content.len().min(100)].to_string(),
                        confidence: 0.7,
                        match_method: MatchMethod::ComponentName,
                        confirmed: false,
                    },
                    deviations,
                    compliance_score: score,
                });
                used_dom_ids.push(dom.node_id);
                used_figma_ids.push(figma.id.clone());
                break;
            }
        }
    }

    // Phase 4: bounding box proximity for remaining visible nodes
    for figma in &flat_figma {
        if used_figma_ids.contains(&figma.id) { continue; }
        if figma.width < 5.0 || figma.height < 5.0 { continue; }

        let mut best_dom: Option<&RenderedNode> = None;
        let mut best_dist = f32::MAX;

        for dom in &dom_nodes {
            if used_dom_ids.contains(&dom.node_id) { continue; }
            if !dom.is_visible { continue; }
            if let Some(ref bb) = dom.bounding_box {
                let size_ratio = (figma.width * figma.height) / (bb.width * bb.height).max(1.0);
                if size_ratio < 0.3 || size_ratio > 3.0 { continue; }
                let dx = figma.x - bb.x;
                let dy = figma.y - bb.y;
                let dist = (dx * dx + dy * dy).sqrt();
                if dist < best_dist {
                    best_dist = dist;
                    best_dom = Some(dom);
                }
            }
        }

        if let Some(dom) = best_dom {
            if best_dist < 50.0 {
                let deviations = compare_node_styles(figma, dom);
                let score = compliance_score(&deviations);
                matches.push(MatchWithDeviations {
                    node_match: NodeMatch {
                        figma_node_id: figma.id.clone(),
                        figma_node_name: figma.name.clone(),
                        dom_node_id: dom.node_id,
                        dom_tag: dom.tag.clone(),
                        dom_text: dom.text_content[..dom.text_content.len().min(100)].to_string(),
                        confidence: 0.5 * (1.0 - (best_dist as f64 / 50.0)).max(0.0),
                        match_method: MatchMethod::BoundingBoxProximity,
                        confirmed: false,
                    },
                    deviations,
                    compliance_score: score,
                });
                used_dom_ids.push(dom.node_id);
                used_figma_ids.push(figma.id.clone());
            }
        }
    }

    let total = flat_figma.len().max(1);
    let matched = matches.len();
    let avg_score: f64 = if matched > 0 {
        matches.iter().map(|m| m.compliance_score).sum::<f64>() / matched as f64
    } else {
        0.0
    };

    let unmatched_figma: Vec<String> = flat_figma.iter()
        .filter(|f| !used_figma_ids.contains(&f.id))
        .map(|f| format!("{} ({})", f.name, f.id))
        .collect();

    let unmatched_dom: Vec<i64> = dom_nodes.iter()
        .filter(|d| !used_dom_ids.contains(&d.node_id) && d.is_visible)
        .filter(|d| d.bounding_box.as_ref().map(|b| b.width > 10.0 && b.height > 10.0).unwrap_or(false))
        .map(|d| d.node_id)
        .collect();

    DesignComparisonResult {
        total_figma_nodes: total,
        matched_nodes: matched,
        unmatched_figma,
        unmatched_dom,
        matches,
        overall_score: avg_score,
    }
}

fn compare_node_styles(figma: &FigmaNode, dom: &RenderedNode) -> Vec<Deviation> {
    let mut devs = Vec::new();
    let cs = &dom.computed_styles;
    let fs = &figma.styles;

    if let Some(ref fc) = fs.fill_color {
        let bg = &cs.background_color;
        let color_match = &cs.color;
        if !colors_close(fc, bg) && !colors_close(fc, color_match) {
            devs.push(Deviation {
                property: "color".into(),
                figma_value: fc.clone(),
                actual_value: format!("bg:{} / text:{}", bg, color_match),
                severity: DeviationSeverity::Major,
                delta: Some(color_distance(fc, bg)),
            });
        }
    }

    if let Some(ffam) = &fs.font_family {
        if !cs.font_family.is_empty() {
            let ffam_lower = ffam.to_lowercase();
            let dom_fam_lower = cs.font_family.to_lowercase();
            if !dom_fam_lower.contains(&ffam_lower) && !ffam_lower.contains(&dom_fam_lower.split(',').next().unwrap_or("").trim()) {
                devs.push(Deviation {
                    property: "font-family".into(),
                    figma_value: ffam.clone(),
                    actual_value: cs.font_family.clone(),
                    severity: DeviationSeverity::Major,
                    delta: None,
                });
            }
        }
    }

    if let Some(fsize) = fs.font_size {
        let delta = (fsize - cs.font_size).abs();
        if delta > 0.5 {
            devs.push(Deviation {
                property: "font-size".into(),
                figma_value: format!("{}px", fsize),
                actual_value: format!("{}px", cs.font_size),
                severity: if delta > 4.0 { DeviationSeverity::Critical } else { DeviationSeverity::Major },
                delta: Some(delta as f64),
            });
        }
    }

    if let Some(fw) = fs.font_weight {
        let delta = (fw - cs.font_weight).abs();
        if delta > 50.0 {
            devs.push(Deviation {
                property: "font-weight".into(),
                figma_value: format!("{}", fw),
                actual_value: format!("{}", cs.font_weight),
                severity: if delta > 200.0 { DeviationSeverity::Major } else { DeviationSeverity::Minor },
                delta: Some(delta as f64),
            });
        }
    }

    if let Some(cr) = fs.corner_radius {
        let actual_cr = parse_px(&cs.border_radius);
        let delta = (cr - actual_cr).abs();
        if delta > 1.0 {
            devs.push(Deviation {
                property: "border-radius".into(),
                figma_value: format!("{}px", cr),
                actual_value: cs.border_radius.clone(),
                severity: DeviationSeverity::Minor,
                delta: Some(delta as f64),
            });
        }
    }

    if let Some(ref bb) = dom.bounding_box {
        let w_delta = (figma.width - bb.width).abs();
        let h_delta = (figma.height - bb.height).abs();
        if w_delta > 5.0 || h_delta > 5.0 {
            devs.push(Deviation {
                property: "size".into(),
                figma_value: format!("{}x{}", figma.width, figma.height),
                actual_value: format!("{}x{}", bb.width, bb.height),
                severity: if w_delta > 20.0 || h_delta > 20.0 { DeviationSeverity::Major } else { DeviationSeverity::Minor },
                delta: Some(((w_delta * w_delta + h_delta * h_delta) as f64).sqrt()),
            });
        }
    }

    if let Some(gap) = fs.gap {
        let actual_gap = parse_px(&cs.gap);
        let delta = (gap - actual_gap).abs();
        if delta > 1.0 {
            devs.push(Deviation {
                property: "gap".into(),
                figma_value: format!("{}px", gap),
                actual_value: cs.gap.clone(),
                severity: DeviationSeverity::Minor,
                delta: Some(delta as f64),
            });
        }
    }

    if let Some(op) = fs.opacity {
        let delta = (op - cs.opacity).abs();
        if delta > 0.05 {
            devs.push(Deviation {
                property: "opacity".into(),
                figma_value: format!("{:.2}", op),
                actual_value: format!("{:.2}", cs.opacity),
                severity: DeviationSeverity::Minor,
                delta: Some(delta as f64),
            });
        }
    }

    devs
}

fn compliance_score(deviations: &[Deviation]) -> f64 {
    if deviations.is_empty() {
        return 1.0;
    }
    let penalty: f64 = deviations.iter().map(|d| match d.severity {
        DeviationSeverity::Critical => 0.3,
        DeviationSeverity::Major => 0.15,
        DeviationSeverity::Minor => 0.05,
        DeviationSeverity::Info => 0.0,
    }).sum();
    (1.0 - penalty).max(0.0)
}

fn flatten_dom(node: &RenderedNode) -> Vec<&RenderedNode> {
    let mut out = vec![node];
    for child in &node.children {
        out.extend(flatten_dom(child));
    }
    out
}

fn flatten_figma(nodes: &[FigmaNode]) -> Vec<&FigmaNode> {
    let mut out = Vec::new();
    for node in nodes {
        if node.visible {
            out.push(node);
            out.extend(flatten_figma(&node.children));
        }
    }
    out
}

fn find_figma_node<'a>(nodes: &'a [FigmaNode], id: &str) -> Option<&'a FigmaNode> {
    for node in nodes {
        if node.id == id { return Some(node); }
        if let Some(found) = find_figma_node(&node.children, id) {
            return Some(found);
        }
    }
    None
}

// ── Color utilities ─────────────────────────────────────────────────────────

fn parse_rgb(s: &str) -> Option<(u8, u8, u8)> {
    let s = s.trim();
    let inner = s.strip_prefix("rgb(").or_else(|| s.strip_prefix("rgba("))?.strip_suffix(')')?;
    let parts: Vec<&str> = inner.split(',').collect();
    if parts.len() < 3 { return None; }
    let r = parts[0].trim().parse::<f64>().ok()? as u8;
    let g = parts[1].trim().parse::<f64>().ok()? as u8;
    let b = parts[2].trim().parse::<f64>().ok()? as u8;
    Some((r, g, b))
}

fn colors_close(a: &str, b: &str) -> bool {
    color_distance(a, b) < 15.0
}

fn color_distance(a: &str, b: &str) -> f64 {
    match (parse_rgb(a), parse_rgb(b)) {
        (Some((r1, g1, b1)), Some((r2, g2, b2))) => {
            let dr = (r1 as f64 - r2 as f64).powi(2);
            let dg = (g1 as f64 - g2 as f64).powi(2);
            let db = (b1 as f64 - b2 as f64).powi(2);
            (dr + dg + db).sqrt()
        }
        _ => 999.0,
    }
}

fn parse_px(s: &str) -> f32 {
    let s = s.trim();
    if s.is_empty() || s == "normal" || s == "none" || s == "auto" { return 0.0; }
    s.trim_end_matches("px").parse::<f32>().unwrap_or(0.0)
}

// ── Node match persistence ──────────────────────────────────────────────────

pub fn load_matches(project_root: &Path) -> Vec<NodeMatch> {
    let path = project_root.join(".wrkr").join("visual").join("figma_matches.json");
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

pub fn save_matches(project_root: &Path, matches: &[NodeMatch]) -> Result<(), String> {
    let dir = project_root.join(".wrkr").join("visual");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("figma_matches.json");
    let json = serde_json::to_string_pretty(matches).map_err(|e| format!("serialize: {}", e))?;
    std::fs::write(&path, json).map_err(|e| format!("write: {}", e))?;
    info!("saved {} figma node matches", matches.len());
    Ok(())
}

pub fn confirm_match(project_root: &Path, figma_node_id: &str, dom_node_id: i64) -> Result<(), String> {
    let mut matches = load_matches(project_root);
    if let Some(m) = matches.iter_mut().find(|m| m.figma_node_id == figma_node_id) {
        m.dom_node_id = dom_node_id;
        m.confirmed = true;
        m.match_method = MatchMethod::UserConfirmed;
        m.confidence = 1.0;
    } else {
        matches.push(NodeMatch {
            figma_node_id: figma_node_id.to_string(),
            figma_node_name: String::new(),
            dom_node_id,
            dom_tag: String::new(),
            dom_text: String::new(),
            confidence: 1.0,
            match_method: MatchMethod::UserConfirmed,
            confirmed: true,
        });
    }
    save_matches(project_root, &matches)
}

pub fn reject_match(project_root: &Path, figma_node_id: &str) -> Result<(), String> {
    let mut matches = load_matches(project_root);
    matches.retain(|m| m.figma_node_id != figma_node_id);
    save_matches(project_root, &matches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixel_diff_identical_images() {
        let w = 4u32;
        let h = 4u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for i in (0..rgba.len()).step_by(4) {
            rgba[i] = 100; rgba[i+1] = 150; rgba[i+2] = 200; rgba[i+3] = 255;
        }
        let png = encode_png(w, h, &rgba);
        let result = pixel_diff(&png, &png, &DiffConfig::default()).unwrap();
        assert_eq!(result.changed_pixels, 0);
        assert!(result.passed);
    }

    #[test]
    fn pixel_diff_detects_changes() {
        let w = 4u32;
        let h = 4u32;
        let mut base_rgba = vec![0u8; (w * h * 4) as usize];
        let mut curr_rgba = vec![0u8; (w * h * 4) as usize];
        for i in (0..base_rgba.len()).step_by(4) {
            base_rgba[i] = 100; base_rgba[i+1] = 100; base_rgba[i+2] = 100; base_rgba[i+3] = 255;
            curr_rgba[i] = 100; curr_rgba[i+1] = 100; curr_rgba[i+2] = 100; curr_rgba[i+3] = 255;
        }
        // Change first pixel significantly
        curr_rgba[0] = 255;
        let base_png = encode_png(w, h, &base_rgba);
        let curr_png = encode_png(w, h, &curr_rgba);
        let result = pixel_diff(&base_png, &curr_png, &DiffConfig::default()).unwrap();
        assert!(result.changed_pixels > 0);
    }

    #[test]
    fn png_roundtrip() {
        let w = 8u32;
        let h = 8u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for i in (0..rgba.len()).step_by(4) {
            rgba[i] = (i % 256) as u8;
            rgba[i+1] = ((i * 3) % 256) as u8;
            rgba[i+2] = ((i * 7) % 256) as u8;
            rgba[i+3] = 255;
        }
        let png = encode_png(w, h, &rgba);
        let decoded = decode_png(&png).unwrap();
        assert_eq!(decoded.width, w);
        assert_eq!(decoded.height, h);
        assert_eq!(decoded.data.len(), rgba.len());
        assert_eq!(decoded.data, rgba);
    }

    #[test]
    fn color_distance_identical() {
        assert!(color_distance("rgb(100, 150, 200)", "rgb(100, 150, 200)") < 0.01);
    }

    #[test]
    fn color_distance_different() {
        let d = color_distance("rgb(255, 0, 0)", "rgb(0, 255, 0)");
        assert!(d > 100.0);
    }

    #[test]
    fn colors_close_within_threshold() {
        assert!(colors_close("rgb(100, 100, 100)", "rgb(105, 98, 102)"));
    }

    #[test]
    fn colors_not_close() {
        assert!(!colors_close("rgb(255, 0, 0)", "rgb(0, 0, 255)"));
    }

    #[test]
    fn parse_px_values() {
        assert_eq!(parse_px("16px"), 16.0);
        assert_eq!(parse_px(""), 0.0);
        assert_eq!(parse_px("normal"), 0.0);
        assert_eq!(parse_px("8.5px"), 8.5);
    }

    #[test]
    fn parse_rgb_values() {
        assert_eq!(parse_rgb("rgb(255, 128, 0)"), Some((255, 128, 0)));
        assert_eq!(parse_rgb("rgba(10, 20, 30, 0.5)"), Some((10, 20, 30)));
    }

    #[test]
    fn figma_color_to_rgb_opaque() {
        let val = serde_json::json!({"r": 1.0, "g": 0.5, "b": 0.0, "a": 1.0});
        assert_eq!(figma_color_to_rgb(&val), "rgb(255, 128, 0)");
    }

    #[test]
    fn figma_color_to_rgb_transparent() {
        let val = serde_json::json!({"r": 0.0, "g": 0.0, "b": 0.0, "a": 0.5});
        assert_eq!(figma_color_to_rgb(&val), "rgba(0, 0, 0, 0.50)");
    }

    #[test]
    fn compliance_score_perfect() {
        assert_eq!(compliance_score(&[]), 1.0);
    }

    #[test]
    fn compliance_score_penalizes() {
        let devs = vec![
            Deviation { property: "color".into(), figma_value: "red".into(), actual_value: "blue".into(), severity: DeviationSeverity::Major, delta: None },
        ];
        let score = compliance_score(&devs);
        assert!(score < 1.0);
        assert!(score > 0.5);
    }

    #[test]
    fn sanitize_filename_replaces_special() {
        assert_eq!(sanitize_filename("https://foo.com/bar?x=1"), "https___foo_com_bar_x_1");
    }

    #[test]
    fn match_persistence_roundtrip() {
        let tmp = std::env::temp_dir().join("wrkr-visual-test-persist");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let matches = vec![NodeMatch {
            figma_node_id: "1:23".into(),
            figma_node_name: "Button".into(),
            dom_node_id: 42,
            dom_tag: "button".into(),
            dom_text: "Submit".into(),
            confidence: 0.95,
            match_method: MatchMethod::TextContent,
            confirmed: true,
        }];

        save_matches(&tmp, &matches).unwrap();
        let loaded = load_matches(&tmp);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].figma_node_id, "1:23");
        assert!(loaded[0].confirmed);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
