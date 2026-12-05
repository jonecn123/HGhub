//! 自动追更：扫描下载目录 → 找出连载中的剧 → 比对在线集数 → 补齐缺集。
//!
//! 目录里只有剧名，没有视频 ID；下载必须用 ID，所以这里维护一份订阅表
//! (`app_data_dir/subscriptions.json`) 记录「剧名 → ID」。下载成功时由前端登记，
//! 老目录没有记录时改用搜索接口按剧名反查，命中结果在界面上标黄让人确认。

use crate::api::Api;
use crate::net::api_direct;
use crate::net::base;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

const FILE: &str = "subscriptions.json";

/// 一条订阅：剧名是目录名（已经过 sanitize），id 是站点视频 ID。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Subscription {
    pub show: String,
    pub id: i64,
    /// 用户是否确认过（搜索反查的结果为 false）
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub added_at: u64,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(FILE))
        .map_err(|e| format!("无法定位应用数据目录：{e}"))
}

fn read(app: &AppHandle) -> Vec<Subscription> {
    let Ok(p) = path(app) else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(p) else { return Vec::new() };
    serde_json::from_str::<Vec<Subscription>>(&text).unwrap_or_default()
}

fn write(app: &AppHandle, list: &[Subscription]) -> Result<(), String> {
    let p = path(app)?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(list).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入订阅表失败：{e}"))?;
    std::fs::rename(&tmp, &p).map_err(|e| format!("保存订阅表失败：{e}"))
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 目录名是否算「连载中」：名字里没有「完结」两字。
/// 用小写比较兼容英文目录写 `wanjie` 的情况吗？不——只认中文，避免误判。
pub fn is_ongoing(name: &str) -> bool {
    !name.contains("完结")
}

/// 只保留看起来像剧名目录的项：排除临时目录、隐藏目录。
fn is_show_dir(p: &Path) -> bool {
    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    !name.starts_with('.') && !name.starts_with(".hgdl-")
}

/// 从文件名里提集号，与 download.rs 的 `episode_from_name` 同口径。
/// 这里再做一份是为了不把私有函数暴露成 pub(crate)；两边规则必须一致。
fn ep_of(stem: &str) -> Option<u32> {
    let chars: Vec<char> = stem.to_uppercase().chars().collect();
    let num = |ds: &[char]| -> Option<u32> {
        let s: String = ds.iter().collect();
        if s.is_empty() || !s.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok().filter(|n| *n > 0)
    };
    // 先认 E03 / EP03 / S01E03（取最后一处）
    let mut last = None;
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == 'E' {
            let mut j = i + 1;
            if j < chars.len() && chars[j] == 'P' {
                j += 1;
            }
            let start = j;
            while j < chars.len() && chars[j].is_ascii_digit() && j - start < 4 {
                j += 1;
            }
            if j > start {
                if let Some(n) = num(&chars[start..j]) {
                    last = Some(n);
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    if last.is_some() {
        return last;
    }
    // 再认「第03集 / 第3话」
    let mut last = None;
    let mut k = 0;
    while k < chars.len() {
        if chars[k] == '第' {
            let start = k + 1;
            let mut j = start;
            while j < chars.len() && chars[j].is_ascii_digit() && j - start < 4 {
                j += 1;
            }
            if j > start {
                if let Some(n) = num(&chars[start..j]) {
                    last = Some(n);
                }
                k = j;
                continue;
            }
        }
        k += 1;
    }
    last
}

fn scan_show(root: &Path) -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut eps = HashSet::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Some((stem, ext)) = name.rsplit_once('.') else { continue };
        if !["mp4", "ts", "mkv", "m4v", "webm", "flv", "avi", "mov", "mpg", "mpeg"]
            .contains(&ext.to_ascii_lowercase().as_str())
        {
            continue;
        }
        if let Some(ep) = ep_of(stem) {
            eps.insert(ep);
        }
    }
    let mut v: Vec<u32> = eps.into_iter().collect();
    v.sort_unstable();
    v
}

#[derive(Debug, Clone, Serialize)]
pub struct FollowShow {
    /// 目录里的剧名（sanitize 过的）
    pub show: String,
    /// 目录绝对路径
    pub dir: String,
    /// 本地已有的集号
    pub have: Vec<u32>,
    /// 订阅表里的 ID（0 = 没有记录，需搜索反查）
    pub id: i64,
    /// ID 是否来自订阅表且已确认
    pub confirmed: bool,
    /// 在线总集数（查到 ID 且请求成功才有值）
    pub total: u32,
    /// 在线详情拉取失败的原因，界面上显示
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FollowScan {
    /// 实际扫描的根目录
    pub root: String,
    pub shows: Vec<FollowShow>,
    /// 跳过的「完结」目录名
    pub skipped: Vec<String>,
}

/// 扫描默认下载目录：列出连载中的剧、已有集数、订阅 ID 与在线总集数。
#[tauri::command]
pub async fn follow_scan(
    app: AppHandle,
    state: State<'_, Api>,
    dir: String,
) -> Result<FollowScan, String> {
    let root = {
        let raw = dir.trim();
        if raw.is_empty() {
            app.path()
                .download_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("HGhub")
        } else {
            PathBuf::from(raw)
        }
    };
    let by_name: HashMap<String, Subscription> = read(&app)
        .into_iter()
        .map(|s| (s.show.clone(), s))
        .collect();
    let origin = base();
    let token = state.session.token(&origin);

    let mut shows = Vec::new();
    let mut skipped = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(FollowScan {
            root: root.to_string_lossy().to_string(),
            shows,
            skipped,
        });
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_dir() || !is_show_dir(&entry.path()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_ongoing(&name) {
            skipped.push(name);
            continue;
        }
        let have = scan_show(&entry.path());
        let sub = by_name.get(name.as_str()).cloned();
        let id = sub.as_ref().map(|s| s.id).unwrap_or(0);
        let confirmed = sub.as_ref().map(|s| s.confirmed).unwrap_or(false);
        let (total, error) = if id > 0 {
            let path = format!("/api/videos/{id}");
            match api_direct(&origin, "GET", &path, None, token.as_deref()).await {
                Ok(info) => {
                    let n = info
                        .get("episodes")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.get("ep_num").and_then(Value::as_u64))
                                .filter(|n| *n > 0)
                                .count() as u32
                        })
                        .unwrap_or(0);
                    (n, None)
                }
                Err(e) => (0, Some(e)),
            }
        } else {
            (0, None)
        };
        shows.push(FollowShow {
            show: name,
            dir: entry.path().to_string_lossy().to_string(),
            have,
            id,
            confirmed,
            total,
            error,
        });
    }
    shows.sort_by(|a, b| a.show.cmp(&b.show));
    Ok(FollowScan {
        root: root.to_string_lossy().to_string(),
        shows,
        skipped,
    })
}

/// 按剧名搜索候选 ID（供没有订阅记录的目录反查）。
#[tauri::command]
pub async fn follow_search(state: State<'_, Api>, q: String) -> Result<Value, String> {
    let q = q.trim();
    if q.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    crate::api::api_search(state, q.to_string(), 1, 8).await
}

#[derive(Debug, Clone, Deserialize)]
pub struct FollowSubReq {
    pub show: String,
    pub id: i64,
    #[serde(default)]
    pub confirmed: bool,
}

/// 登记 / 更新订阅（下载完成、或用户在追更面板确认 ID 时调用）。
#[tauri::command]
pub async fn follow_sub_add(app: AppHandle, req: FollowSubReq) -> Result<Value, String> {
    if req.id <= 0 || req.show.trim().is_empty() {
        return Err("剧名或 ID 无效".into());
    }
    let show = req.show.trim().to_string();
    let mut list = read(&app);
    if let Some(s) = list.iter_mut().find(|s| s.show == show) {
        s.id = req.id;
        if req.confirmed {
            s.confirmed = true;
        }
    } else {
        list.push(Subscription {
            show,
            id: req.id,
            confirmed: req.confirmed,
            added_at: now(),
        });
    }
    write(&app, &list)?;
    Ok(json!({ "ok": true }))
}

/// 移除订阅（目录已标「完结」或用户不想再追）。
#[tauri::command]
pub async fn follow_sub_remove(app: AppHandle, show: String) -> Result<Value, String> {
    let mut list = read(&app);
    list.retain(|s| s.show != show);
    write(&app, &list)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ongoing_name_checks_only_chinese_marker() {
        assert!(is_ongoing("神瞳觉醒 第一季"));
        assert!(!is_ongoing("神瞳觉醒（完结）"));
        assert!(!is_ongoing("某剧完结篇"));
        assert!(is_ongoing("wanjie special"));
    }

    #[test]
    fn episode_extraction_matches_download_rules() {
        assert_eq!(ep_of("剧名 - E03 - 标题"), Some(3));
        assert_eq!(ep_of("第02集"), Some(2));
        assert_eq!(ep_of("剧名 S01E07"), Some(7));
        assert_eq!(ep_of("花絮"), None);
    }
}
